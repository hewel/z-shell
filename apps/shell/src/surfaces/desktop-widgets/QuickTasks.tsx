import {
  For,
  Show,
  TextField,
  createMemo,
  createSignal,
  cx,
  flush,
  onCleanup,
  type Accessor,
} from "@hewel/zgui";
import { M3Button, M3IconButton } from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";
import type { QuickTasksList } from "../../desktop-widget-layout.ts";
import type { QuickTasksModel } from "./quick-tasks.ts";
import styles from "./Widgets.module.css";

function TasksContent(props: {
  readonly model: QuickTasksModel;
  readonly list: Accessor<QuickTasksList>;
  readonly onFocusChange: (focused: boolean) => void;
}) {
  const [draft, setDraft] = createSignal("");
  const [draftError, setDraftError] = createSignal<string>();
  const [focused, setFocused] = createSignal(false);
  onCleanup(() => props.onFocusChange(false));
  const completed = createMemo(() =>
    props.list().items.reduce((count, task) => count + Number(task.done), 0),
  );
  const taskCount = () => props.list().items.length;
  const full = () => taskCount() >= 200;
  async function add() {
    const text = draft();
    const trimmed = text.trim();
    if (!trimmed || full() || props.model.busy()) return;
    let count = 0;
    for (const _char of trimmed) {
      if (++count > 256) {
        setDraftError("Use 256 characters or fewer");
        return;
      }
    }
    if ((await props.model.apply({ op: "add", text: trimmed })) && draft() === text) setDraft("");
  }
  return (
    <>
      <row class={cx("zs-widget-header", styles.between)}>
        <text class={cx("zs-widget-title", styles.title)}>Quick Tasks</text>
        <Show when={taskCount() > 0}>
          <text class={styles.secondary} data-tabular="true">
            {completed()} / {taskCount()} completed
          </text>
        </Show>
      </row>
      <scroll class={styles.tasksScroll} role="scrollView" ariaLabel="Tasks">
        <column>
          <Show
            when={taskCount() > 0}
            fallback={<text class={styles.secondary}>No tasks yet</text>}
          >
            <For each={props.list().items} keyed={(task) => task.id}>
              {(task) => (
                <control
                  layout
                  role="checkBox"
                  checked={task().done}
                  tabIndex={0}
                  class={styles.task}
                  testId={`widget-task-${task().id}`}
                  ariaLabel={task().text}
                  disabled={props.model.busy()}
                  onClick={() => {
                    void props.model.apply({ op: "set_done", id: task().id, done: !task().done });
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== " " && event.key !== "Enter") return;
                    event.preventDefault();
                    void props.model.apply({ op: "set_done", id: task().id, done: !task().done });
                  }}
                >
                  <box ariaHidden class={styles.checkbox} data-done={task().done ? "true" : null}>
                    <Show when={task().done}>
                      <ShellIcon name="check" size={12} color="var(--color-on-primary)" />
                    </Show>
                  </box>
                  <text class={styles.taskText} data-done={task().done ? "true" : null}>
                    {task().text}
                  </text>
                </control>
              )}
            </For>
          </Show>
        </column>
      </scroll>
      <row
        layout="position"
        class={cx(styles.inline, styles.entry)}
        data-composite-input="true"
        data-focused={focused() ? "true" : null}
      >
        <TextField
          class={cx("zs-input", styles.taskInput, "shell-composite-field")}
          testId="widget-task-input"
          ariaLabel="New task"
          placeholder={full() ? "Task limit reached" : "Add a task…"}
          value={draft()}
          readOnly={full()}
          onInput={(event) => {
            setDraft(event.value);
            setDraftError(undefined);
          }}
          onFocus={() =>
            flush(() => {
              setFocused(true);
              props.onFocusChange(true);
            })
          }
          onBlur={() => {
            setFocused(false);
            props.onFocusChange(false);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.isComposing) return;
            event.preventDefault();
            void add();
          }}
        />
        <M3IconButton
          size="sm"
          ariaLabel="Add task"
          testId="widget-task-add"
          disabled={!draft().trim() || full() || props.model.busy()}
          onClick={() => void add()}
        >
          <ShellIcon name="add" size={16} color="currentColor" />
        </M3IconButton>
      </row>
      <Show when={draftError() ?? props.model.error()}>
        {(error) => (
          <text role="status" class={styles.taskError}>
            {error()}
          </text>
        )}
      </Show>
    </>
  );
}

export function QuickTasks(props: {
  readonly model: QuickTasksModel;
  readonly locked: boolean;
  readonly onFocusChange: (focused: boolean) => void;
}) {
  return (
    <column class={styles.tasks}>
      <Show
        when={!props.locked && props.model.available() && props.model.list()}
        fallback={
          <column class={styles.empty}>
            <text class={cx("zs-widget-title", styles.title)}>Quick Tasks</text>
            <text role="status" class={styles.secondary}>
              {props.locked
                ? "Tasks hidden while locked"
                : !props.model.available()
                  ? "Tasks unavailable"
                  : (props.model.error() ?? "Loading tasks…")}
            </text>
            <Show when={!props.locked && props.model.available() && props.model.error()}>
              <M3Button size="sm" variant="neutral-tonal" onClick={props.model.retry}>
                <text>Retry</text>
              </M3Button>
            </Show>
          </column>
        }
      >
        {(list) => (
          <TasksContent model={props.model} list={list} onFocusChange={props.onFocusChange} />
        )}
      </Show>
    </column>
  );
}
