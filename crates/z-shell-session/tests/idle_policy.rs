use z_shell_protocol::{InhibitorEntry, InhibitorScope, TopicOwner};
use z_shell_session::idle::{
    ActionCompletion, Caffeine, IdleAction, IdleConfig, IdleEffect, IdlePolicy, IdleRule,
    LockState, MediaPlayback, ScreenOffState, SleepState,
};

fn rule(name: &str, action: IdleAction, fade: u32) -> IdleRule {
    IdleRule {
        name: name.into(),
        enabled: true,
        timeout_seconds: 60,
        locked_timeout_seconds: None,
        action,
        resume_command: None,
        pre_action_fade_seconds: fade,
    }
}

fn watch(effects: &[IdleEffect], index: usize) -> u64 {
    effects
        .iter()
        .find_map(|e| match e {
            IdleEffect::StartWatch {
                rule_index, token, ..
            } if *rule_index == index => Some(*token),
            _ => None,
        })
        .expect("rule watch")
}

fn run_action_id(effects: &[IdleEffect]) -> u64 {
    match effects {
        [IdleEffect::RunAction { action_id, .. }] => *action_id,
        other => panic!("expected single RunAction, got {other:?}"),
    }
}

#[test]
fn keep_awake_inhibits_only_sleep_and_preserves_screen_off_and_fading_lock() {
    let mut policy = IdlePolicy::default();
    let effects = policy
        .configure(IdleConfig {
            rules: vec![
                rule("screen-off", IdleAction::ScreenOff, 0),
                rule("lock", IdleAction::Lock, 10),
                rule("suspend", IdleAction::LockAndSuspend, 10),
            ],
        })
        .unwrap();
    let (screen_tok, lock_tok, suspend_tok) =
        (watch(&effects, 0), watch(&effects, 1), watch(&effects, 2));

    // 1. Apply ScreenOff to completion.
    assert!(!policy.is_screen_off_applied());
    let screen_id = run_action_id(&policy.idle(0, screen_tok));
    assert!(
        policy
            .action_completed(screen_id, ActionCompletion::Succeeded)
            .is_empty()
    );
    assert!(policy.is_screen_off_applied());

    // 2. Start warning fade on Lock AND LockAndSuspend.
    let fade_token = match policy.idle(1, lock_tok).as_slice() {
        [IdleEffect::WarningStarted { token, .. }] => *token,
        other => panic!("expected WarningStarted for lock, got {other:?}"),
    };
    assert!(policy.idle(2, suspend_tok).is_empty());

    // 3. Enabling Keep awake preserves ScreenOff and Lock fade, cancelling only LockAndSuspend.
    let on = policy.set_caffeine_with_schedule(Caffeine::Enabled, Some(Some(1_800)), 5_000);
    assert!(!on.iter().any(|e| matches!(
        e,
        IdleEffect::ResumeAction { .. }
            | IdleEffect::WarningCancelled { .. }
            | IdleEffect::CancelWatch { rule_index: 1, .. }
    )));
    assert!(
        on.iter()
            .any(|e| matches!(e, IdleEffect::CancelWatch { rule_index: 2, .. }))
    );

    let snap = policy.snapshot();
    assert!(
        (
            snap.caffeine,
            snap.caffeine_scope,
            snap.caffeine_duration_seconds,
            snap.caffeine_expires_at_ms
        ) == (
            true,
            InhibitorScope::Sleep,
            Some(1_800),
            Some(5_000 + 1_800_000)
        )
    );
    assert_eq!(
        (
            snap.active_inhibitors.len(),
            snap.active_inhibitors[0].scope
        ),
        (1, InhibitorScope::Sleep)
    );

    // 4. Fade completion runs ONLY Lock (LockAndSuspend was cancelled out of Fading).
    assert!(matches!(
        policy.fade_complete(fade_token).as_slice(),
        [IdleEffect::RunAction {
            rule_index: 1,
            action: IdleAction::Lock,
            ..
        }]
    ));

    // 5. Disabling Keep awake preserves ScreenOff and restarts LockAndSuspend watch.
    let off = policy.set_caffeine_with_schedule(Caffeine::Disabled, None, 10_000);
    assert!(
        !off.iter()
            .any(|e| matches!(e, IdleEffect::ResumeAction { .. }))
    );
    assert_eq!(
        (
            policy.snapshot().caffeine_duration_seconds,
            policy.snapshot().caffeine_expires_at_ms
        ),
        (Some(1_800), None)
    );
    assert!(
        off.iter()
            .any(|e| matches!(e, IdleEffect::StartWatch { rule_index: 2, .. }))
    );
}

#[test]
fn inhibitor_scopes_mpris_and_sleep_block_predicate_match_target_actions() {
    let mut policy = IdlePolicy::default();
    let initial = policy
        .configure(IdleConfig {
            rules: vec![
                rule("screen", IdleAction::ScreenOff, 0),
                rule("lock", IdleAction::Lock, 0),
                rule("sleep", IdleAction::Suspend, 0),
            ],
        })
        .unwrap();
    assert!(!policy.is_sleep_blocked());

    // Running action cancelled by caffeine immediately emits ResumeAction upon completion.
    let sleep_tok = watch(&initial, 2);
    let action_id = run_action_id(&policy.idle(2, sleep_tok));
    let inhibited = policy.set_caffeine(Caffeine::Enabled);
    assert!(policy.is_sleep_blocked());
    assert_eq!(
        policy.sleep_block_reason().as_deref(),
        Some("Keep awake is active")
    );
    assert!(
        !inhibited
            .iter()
            .any(|e| matches!(e, IdleEffect::ResumeAction { .. }))
    );
    assert!(policy.idle(2, sleep_tok).is_empty());
    assert!(matches!(
        policy
            .action_completed(action_id, ActionCompletion::Succeeded)
            .as_slice(),
        [IdleEffect::ResumeAction { .. }]
    ));
    let released = policy.set_caffeine(Caffeine::Disabled);
    assert!(!policy.is_sleep_blocked());

    // MPRIS playback inhibits idle actions without triggering OS sleep:block, then restarts on Idle.
    let mpris_tok = watch(&released, 2);
    policy.set_media_playing(MediaPlayback::Playing);
    assert!(!policy.is_sleep_blocked());
    assert!(policy.idle(2, mpris_tok).is_empty());
    assert_eq!(policy.snapshot().active_inhibitors.len(), 1);
    let resumed = policy.set_media_playing(MediaPlayback::Idle);
    run_action_id(&policy.idle(2, watch(&resumed, 2)));

    // Plugin inhibitor scopes filter matching rules and restrict sleep:block to Sleep scope.
    let cases = [
        (
            InhibitorScope::Idle,
            "presentation",
            [].as_slice(),
            false,
            None,
        ),
        (
            InhibitorScope::Lock,
            "meeting",
            [0, 2].as_slice(),
            false,
            None,
        ),
        (
            InhibitorScope::Sleep,
            "compile",
            [0, 1].as_slice(),
            true,
            Some("compile"),
        ),
    ];
    for (i, &(scope, reason, expected_watched, blocks_sleep, expected_reason)) in
        cases.iter().enumerate()
    {
        let effects = policy.sync_plugin_inhibitors(&[InhibitorEntry {
            cookie: (i + 1) as u64,
            scope,
            reason: reason.into(),
            owner: TopicOwner::Core,
        }]);
        let watched: Vec<_> = effects
            .iter()
            .filter_map(|e| match e {
                IdleEffect::StartWatch { rule_index, .. } => Some(*rule_index),
                _ => None,
            })
            .collect();
        assert_eq!(watched, expected_watched, "{scope:?}");
        assert_eq!(
            (
                policy.is_sleep_blocked(),
                policy.sleep_block_reason().as_deref()
            ),
            (blocks_sleep, expected_reason),
            "{scope:?}"
        );
        for &idx in expected_watched {
            run_action_id(&policy.idle(idx, watch(&effects, idx)));
        }
    }
    policy.sync_plugin_inhibitors(&[]);
    assert!(!policy.is_sleep_blocked());
}

#[test]
fn activity_cancels_warning_fade_and_rejects_stale_callbacks() {
    let mut policy = IdlePolicy::default();
    let token = watch(
        &policy
            .configure(IdleConfig {
                rules: vec![rule("lock", IdleAction::Lock, 5)],
            })
            .unwrap(),
        0,
    );
    let fade_token = match policy.idle(0, token).as_slice() {
        [
            IdleEffect::WarningStarted {
                token,
                fade_seconds: 5,
                ..
            },
        ] => *token,
        other => panic!("unexpected warning effects: {other:?}"),
    };
    assert_eq!(
        policy.snapshot().warning.as_ref().map(|w| w.fade_seconds),
        Some(5)
    );
    let cancelled = policy.activity();
    assert!(
        cancelled
            .iter()
            .any(|e| matches!(e, IdleEffect::WarningCancelled { token } if *token == fade_token))
    );
    assert!(policy.snapshot().warning.is_none());
    assert!(policy.fade_complete(fade_token).is_empty());
    assert!(policy.idle(0, token).is_empty());
}

#[test]
fn locked_timeout_and_resume_command_are_applied_once_per_activity_cycle() {
    let mut policy = IdlePolicy::default();
    let mut custom = rule(
        "custom",
        IdleAction::CustomCommand(vec!["/bin/true".into()]),
        0,
    );
    custom.locked_timeout_seconds = Some(10);
    custom.resume_command = Some(vec!["/bin/echo".into(), "resume".into()]);
    let token = watch(
        &policy
            .configure(IdleConfig {
                rules: vec![custom],
            })
            .unwrap(),
        0,
    );
    let locked = policy.set_lock_state(LockState::Locked);
    assert!(locked.iter().any(|e| matches!(
        e,
        IdleEffect::StartWatch {
            timeout_seconds: 10,
            ..
        }
    )));
    let action_id = run_action_id(&policy.idle(0, watch(&locked, 0)));
    policy.action_completed(action_id, ActionCompletion::Succeeded);
    assert_eq!(
        policy
            .activity()
            .iter()
            .filter(|e| matches!(e, IdleEffect::ResumeAction { .. }))
            .count(),
        1
    );
    assert!(
        policy
            .activity()
            .iter()
            .all(|e| !matches!(e, IdleEffect::ResumeAction { .. }))
    );
    assert!(policy.idle(0, token).is_empty());
}

#[test]
fn sleep_defers_successful_resume_until_wake() {
    let mut policy = IdlePolicy::default();
    let token = watch(
        &policy
            .configure(IdleConfig {
                rules: vec![rule("screen", IdleAction::ScreenOff, 0)],
            })
            .unwrap(),
        0,
    );
    let action_id = run_action_id(&policy.idle(0, token));
    policy.set_sleep_state(SleepState::Sleeping);
    assert!(
        policy
            .action_completed(action_id, ActionCompletion::Succeeded)
            .is_empty()
    );
    let wake = policy.set_sleep_state(SleepState::Awake);
    assert!(!policy.is_screen_off_applied());
    assert!(
        wake.iter()
            .any(|e| matches!(e, IdleEffect::ResumeAction { .. }))
    );
}

#[test]
fn invalid_rules_are_rejected_without_partial_reconfiguration() {
    let mut policy = IdlePolicy::default();
    let original = policy.snapshot().rules;
    let mut invalid = rule("custom", IdleAction::CustomCommand(Vec::new()), 0);
    invalid.timeout_seconds = 0;
    assert!(
        policy
            .configure(IdleConfig {
                rules: vec![invalid]
            })
            .is_err()
    );
    assert_eq!(policy.snapshot().rules, original);
}

#[test]
fn reconcile_lagged_screen_off_recovers_running_actions_and_prunes_cancelled_entries() {
    let mut policy = IdlePolicy::default();
    let token = watch(
        &policy
            .configure(IdleConfig {
                rules: vec![rule("screen-off", IdleAction::ScreenOff, 0)],
            })
            .unwrap(),
        0,
    );

    // 1. Uncancelled Running(action_id) is surfaced so lagged receiver can drive Off + complete.
    let action_id = run_action_id(&policy.idle(0, token));
    assert_eq!(
        policy.reconcile_lagged_screen_off(),
        (vec![action_id], ScreenOffState::Inactive)
    );
    assert!(
        policy
            .action_completed(action_id, ActionCompletion::Succeeded)
            .is_empty()
    );
    assert_eq!(
        policy.reconcile_lagged_screen_off(),
        (Vec::new(), ScreenOffState::Applied)
    );

    let resume = policy.activity();
    assert!(resume.iter().any(|e| matches!(
        e,
        IdleEffect::ResumeAction {
            action: IdleAction::ScreenOff,
            ..
        }
    )));
    let next_token = watch(&resume, 0);

    // 2. Cancelled Running(action_id) is pruned and late completion immediately emits ResumeAction.
    let cancelled_id = run_action_id(&policy.idle(0, next_token));
    let _ = policy.activity();
    assert_eq!(
        policy.reconcile_lagged_screen_off(),
        (Vec::new(), ScreenOffState::Inactive)
    );
    assert_eq!(
        policy.action_completed(cancelled_id, ActionCompletion::Succeeded),
        vec![IdleEffect::ResumeAction {
            rule_name: "screen-off".into(),
            action: IdleAction::ScreenOff,
            resume_command: None
        }]
    );
}
