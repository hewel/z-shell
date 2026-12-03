#[allow(dead_code)]
mod common;

use common::{client, fixture, receive, subscribe};
use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use z_shell_bus::BusLimits;
use z_shell_protocol::{
    MAX_FRAME_BYTES, RequestId, ServerMessage, TopicName, TopicSnapshot, TopicUpdate, encode_line,
    methods,
};
use z_shell_system::telemetry::{MountStat, Sampler, ThermalCategory};
use z_shell_system::{SystemBusAddress, SystemOptions, SystemServices};

struct TelemetryFixture {
    _dir: tempfile::TempDir,
    proc_root: PathBuf,
    sys_root: PathBuf,
}

impl TelemetryFixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let proc_root = dir.path().join("proc");
        let sys_root = dir.path().join("sys");
        fs::create_dir_all(&proc_root).unwrap();
        Self {
            _dir: dir,
            proc_root,
            sys_root,
        }
    }

    fn write_at(root: &Path, rel: &str, content: impl AsRef<[u8]>) {
        let path = root.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    fn proc(&self, rel: &str, content: impl AsRef<[u8]>) {
        Self::write_at(&self.proc_root, rel, content);
    }

    fn sys(&self, rel: &str, content: impl AsRef<[u8]>) {
        Self::write_at(&self.sys_root, rel, content);
    }

    fn sys_dir(&self, rel: &str) {
        fs::create_dir_all(self.sys_root.join(rel)).unwrap();
    }

    fn sys_files(&self, prefix: &str, files: &[(&str, &str)]) {
        for &(rel, content) in files {
            self.sys(&format!("{prefix}/{rel}"), content);
        }
    }

    fn set_link(&self, iface: &str, state: &str) {
        let typ = if iface == "lo" { "772" } else { "1" };
        self.sys_files(
            &format!("class/net/{iface}"),
            &[("operstate", state), ("type", typ)],
        );
    }

    fn write_net_dev(&self, rows: &[(&str, u64, u64)]) {
        let mut text = String::from("Inter-| Receive | Transmit\nface |bytes\n");
        for &(name, rx, tx) in rows {
            text.push_str(&format!(
                "{name}: {rx} 10 0 0 0 0 0 0 {tx} 10 0 0 0 0 0 0\n"
            ));
        }
        self.proc("net/dev", text);
    }

    fn add_thermal_zone(&self, id: u32, kind: &str, temp: &str) {
        self.sys_files(
            &format!("class/thermal/thermal_zone{id}"),
            &[("type", kind), ("temp", temp)],
        );
    }

    fn sampler(&self) -> Sampler {
        Sampler::new(&self.proc_root, &self.sys_root)
    }
}

#[test]
fn samples_cpu_per_core_freq_retractions_resets_and_gaps() {
    let f = TelemetryFixture::new();
    f.proc(
        "stat",
        "cpu 200 0 0 800 40 0 0 0\ncpu0 100 0 0 400 20 0 0 0\ncpu1 100 0 0 400 20 0 0 0\n",
    );
    f.proc("cpuinfo", "processor\t: 0\nmodel name\t: AMD Ryzen 7 7840U\ncpu MHz\t\t: 3200.5\n\nprocessor\t: 1\nmodel name\t: AMD Ryzen 7 7840U\ncpu MHz\t\t: 3600.5\n");
    f.proc("loadavg", "1.42 1.18 0.96 2/512 1234\n");
    f.proc("uptime", "15480.75 98765.00\n");

    let t0 = Instant::now();
    let mut sampler = f.sampler();
    let s0 = sampler.sample_at(t0);
    assert_eq!(s0.cpu_usage_percent, None);
    let cpu0 = s0.cpu.unwrap();
    assert_eq!(cpu0.core_count, 2);
    assert_eq!(cpu0.per_core_usage_percent, [None, None]);
    assert_eq!(cpu0.frequency_mhz, Some(3401));
    assert_eq!(cpu0.model_name.as_deref(), Some("AMD Ryzen 7 7840U"));
    assert_eq!(cpu0.load_average, Some([1.42, 1.18, 0.96]));
    assert_eq!(cpu0.uptime_seconds, Some(15480));

    // Prefer cpufreq over cpuinfo, cache model_name after removing cpuinfo, and recover from NO_HZ retractions.
    for (core, khz) in [(0, "3800000"), (1, "4000000")] {
        f.sys(
            &format!("devices/system/cpu/cpu{core}/cpufreq/scaling_cur_freq"),
            khz,
        );
    }
    fs::remove_file(f.proc_root.join("cpuinfo")).unwrap();
    f.proc(
        "stat",
        "cpu 250 0 0 851 39 0 0 0\ncpu0 125 0 0 426 19 0 0 0\ncpu1 140 0 0 398 20 0 0 0\n",
    );
    let s1 = sampler.sample_at(t0 + Duration::from_secs(1));
    let cpu1 = s1.cpu.unwrap();
    assert_eq!(s1.cpu_usage_percent, Some(50.0));
    assert_eq!(cpu1.per_core_usage_percent, [Some(50.0), Some(100.0)]);
    assert_eq!(cpu1.frequency_mhz, Some(3900));
    assert_eq!(cpu1.model_name.as_deref(), Some("AMD Ryzen 7 7840U"));

    // Zero tick delta -> None.
    let s2 = sampler.sample_at(t0 + Duration::from_secs(2));
    assert_eq!(s2.cpu_usage_percent, None);

    // Genuine busy-counter reset on aggregate & cpu0 emits None while cpu1 stays valid, then recovers.
    f.proc(
        "stat",
        "cpu 240 0 0 900 39 0 0 0\ncpu0 120 0 0 450 19 0 0 0\ncpu1 160 0 0 418 20 0 0 0\n",
    );
    let s3 = sampler.sample_at(t0 + Duration::from_secs(3));
    assert_eq!(s3.cpu_usage_percent, None);
    assert_eq!(s3.cpu.unwrap().per_core_usage_percent, [None, Some(50.0)]);

    f.proc(
        "stat",
        "cpu 260 0 0 920 39 0 0 0\ncpu0 130 0 0 460 19 0 0 0\ncpu1 170 0 0 428 20 0 0 0\n",
    );
    let s4 = sampler.sample_at(t0 + Duration::from_secs(4));
    assert_eq!(s4.cpu_usage_percent, Some(50.0));

    // Missing /proc/stat clears baseline so reappearing /proc/stat produces no delta across the gap.
    fs::remove_file(f.proc_root.join("stat")).unwrap();
    let s5 = sampler.sample_at(t0 + Duration::from_secs(5));
    assert_eq!(s5.cpu_usage_percent, None);
    f.proc("stat", "cpu 270 0 0 930 39 0 0 0\n");
    let s6 = sampler.sample_at(t0 + Duration::from_secs(6));
    assert_eq!(s6.cpu_usage_percent, None);
}

#[test]
fn memory_optional_fields_and_swap_never_invalidate_valid_memory() {
    let f = TelemetryFixture::new();
    f.proc("meminfo", "MemTotal: 32768 kB\nMemAvailable: 20480 kB\nCached: corrupt\nBuffers: 512 MB\nSReclaimable: 1024 kB\nSwapTotal: bad kB\nSwapFree: 1024 kB\n");
    let mut sampler = f.sampler();
    let s1 = sampler.sample();
    let mem1 = s1
        .memory
        .expect("valid memory must survive bad optional fields");
    assert_eq!(mem1.total_bytes, 32_768 * 1024);
    assert_eq!(mem1.available_bytes, 20_480 * 1024);
    assert_eq!(mem1.used_bytes, 12_288 * 1024);
    assert_eq!(mem1.cached_bytes, None);
    assert_eq!(mem1.buffers_bytes, None);
    assert_eq!(mem1.reclaimable_bytes, Some(1024 * 1024));
    assert_eq!(s1.swap, None);

    f.proc("meminfo", "MemTotal: 32768 kB\nMemAvailable: 20480 kB\nCached: 4096 kB\nBuffers: 512 kB\nSReclaimable: 1024 kB\nSwapTotal: 8192 kB\nSwapFree: 7168 kB\n");
    let s2 = sampler.sample();
    let mem2 = s2.memory.unwrap();
    assert_eq!(mem2.cached_bytes, Some(4096 * 1024));
    assert_eq!(mem2.buffers_bytes, Some(512 * 1024));
    assert_eq!(mem2.reclaimable_bytes, Some(1024 * 1024));
    let swap = s2.swap.unwrap();
    assert_eq!(swap.total_bytes, 8192 * 1024);
    assert_eq!(swap.free_bytes, 7168 * 1024);
    assert_eq!(swap.used_bytes, 1024 * 1024);
}

#[test]
fn multi_gpu_drm_hwmon_stable_order_and_partial_telemetry_retention() {
    let f = TelemetryFixture::new();
    f.sys_dir("class/drm/card0-DP-1"); // connector must be ignored
    f.sys_files(
        "class/drm/card1/device",
        &[
            ("uevent", "DRIVER=i915\nPCI_SLOT_NAME=0000:00:02.0\n"),
            ("mem_info_vram_used", "536870912\n"),
            ("mem_info_vram_total", "4294967296\n"),
            ("hwmon/hwmon3/temp1_input", "41000\n"),
        ],
    );

    let real_card0 = f.sys_root.join("devices/pci0000:c1/0000:c1:00.0");
    f.sys_dir("bus/pci/drivers/amdgpu");
    f.sys_files(
        "devices/pci0000:c1/0000:c1:00.0",
        &[
            ("uevent", "PCI_SLOT_NAME=0000:c1:00.0\n"),
            ("product_name", "Radeon 780M\n"),
            ("gpu_busy_percent", "18\n"),
            ("mem_info_vram_used", "2147483648\n"),
            ("mem_info_vram_total", "12884901888\n"),
            ("pp_dpm_sclk", "0: 800Mhz\n1: 1450Mhz *\n2: 2700Mhz\n"),
            ("hwmon/hwmon1/temp1_label", "edge\n"),
            ("hwmon/hwmon1/temp1_input", "46000\n"),
            ("hwmon/hwmon1/power1_average", "14200000\n"),
        ],
    );
    symlink(
        f.sys_root.join("bus/pci/drivers/amdgpu"),
        real_card0.join("driver"),
    )
    .unwrap();
    f.sys_dir("class/drm/card0");
    symlink(&real_card0, f.sys_root.join("class/drm/card0/device")).unwrap();

    let t0 = Instant::now();
    let mut sampler = f.sampler();
    let s1 = sampler.sample_at(t0);
    assert_eq!(s1.gpus.len(), 2);
    let (g0, g1) = (&s1.gpus[0], &s1.gpus[1]);
    assert_eq!(g0.id, "card0");
    assert_eq!(g0.name.as_deref(), Some("Radeon 780M"));
    assert_eq!(g0.driver.as_deref(), Some("amdgpu"));
    assert_eq!(g0.utilization_percent, Some(18.0));
    assert_eq!(g0.vram_used_bytes, Some(2_147_483_648));
    assert_eq!(g0.vram_total_bytes, Some(12_884_901_888));
    assert_eq!(g0.temperature_millicelsius, Some(46_000));
    assert_eq!(g0.power_milliwatts, Some(14_200));
    assert_eq!(g0.clock_mhz, Some(1450));
    assert_eq!(g1.id, "card1");
    assert_eq!(g1.driver.as_deref(), Some("i915"));
    assert_eq!(g1.utilization_percent, None);
    assert_eq!(g1.vram_total_bytes, Some(4_294_967_296));
    assert_eq!(g1.temperature_millicelsius, Some(41_000));

    // Primary GPU switch emits a None transition gap in gpu_percent history.
    fs::remove_dir_all(f.sys_root.join("class/drm/card0")).unwrap();
    f.sys("class/drm/card1/device/gpu_busy_percent", "55\n");
    let s2 = sampler.sample_at(t0 + Duration::from_secs(1));
    assert_eq!(s2.gpus.len(), 1);
    assert_eq!(s2.gpus[0].id, "card1");
    assert_eq!(
        s2.history.unwrap().window_60s.gpu_percent,
        [Some(18.0), None]
    );
    let s3 = sampler.sample_at(t0 + Duration::from_secs(2));
    assert_eq!(
        s3.history.unwrap().window_60s.gpu_percent,
        [Some(18.0), None, Some(55.0)]
    );
}

#[test]
fn disk_io_single_layer_excludes_partitions_and_stacked_dm_md_devices() {
    let f = TelemetryFixture::new();
    f.sys_dir("class/block/nvme0n1/slaves");
    f.sys("class/block/nvme0n1p2/partition", "2\n");
    f.sys("class/block/dm-0/slaves/nvme0n1p2", "");
    f.sys("class/block/md0/slaves/sda", "");
    f.sys_dir("class/block/loop0");
    f.sys_dir("class/block/zram0");

    let write_diskstats = |base_r: u64, base_w: u64| {
        let rows = [
            (259, 0, "nvme0n1", 1),
            (259, 2, "nvme0n1p2", 1),
            (253, 0, "dm-0", 1),
            (9, 0, "md0", 1),
            (7, 0, "loop0", 5),
            (252, 0, "zram0", 5),
        ];
        let content: String = rows
            .iter()
            .map(|&(maj, min, name, m)| {
                format!(
                    "{maj} {min} {name} 10 0 {} 10 10 0 {} 10 0 0 0\n",
                    base_r * m,
                    base_w * m
                )
            })
            .collect();
        f.proc("diskstats", content);
    };

    let t0 = Instant::now();
    let mut sampler = f.sampler();
    write_diskstats(1000, 2000);
    assert_eq!(
        sampler.sample_at(t0).storage.unwrap().read_bytes_per_sec,
        None
    );

    write_diskstats(1200, 2100);
    let st2 = sampler
        .sample_at(t0 + Duration::from_secs(1))
        .storage
        .unwrap();
    assert_eq!(st2.read_bytes_per_sec, Some(102_400));
    assert_eq!(st2.write_bytes_per_sec, Some(51_200));

    write_diskstats(50, 50);
    let st3 = sampler
        .sample_at(t0 + Duration::from_secs(2))
        .storage
        .unwrap();
    assert_eq!(st3.read_bytes_per_sec, None);
    assert_eq!(st3.write_bytes_per_sec, None);
}

#[test]
fn mounts_are_isolated_local_only_and_deduplicate_shared_home_capacity() {
    let f = TelemetryFixture::new();
    f.proc(
        "mounts",
        "/dev/nvme0n1p2 / btrfs rw,subvol=/@ 0 0\n\
         /dev/nvme0n1p2 /home btrfs rw,subvol=/@home 0 0\n\
         /dev/nvme0n1p1 /boot/efi vfat rw 0 0\n\
         server:/share /mnt/nfs nfs4 rw 0 0\n\
         sshfs#host:/ /mnt/remote fuse.sshfs rw 0 0\n\
         systemd-1 /mnt/auto autofs rw 0 0\n\
         tmpfs /tmp tmpfs rw 0 0\n\
         /dev/sda1 /mnt/data ext4 rw 0 0\n",
    );
    assert!(f.sampler().sample().storage.is_none());

    let stat = |total_bytes, available_bytes, fsid| MountStat {
        total_bytes,
        available_bytes,
        filesystem_id: Some(fsid),
    };
    let mut injected =
        f.sampler()
            .with_mount_stat_provider(move |mp: &Path| match mp.to_str()? {
                "/" | "/home" => Some(stat(1_000_000_000_000, 360_000_000_000, 42)),
                "/mnt/data" => Some(stat(2_000_000_000_000, 1_200_000_000_000, 99)),
                other => panic!("unexpected statvfs query on non-whitelisted mount: {other}"),
            });
    let mounts = injected.sample().storage.unwrap().mounts;
    assert_eq!(mounts.len(), 2);
    assert_eq!(mounts[0].mount_point, "/");
    assert_eq!(mounts[0].device, "nvme0n1p2");
    assert_eq!(mounts[0].used_bytes, 640_000_000_000);
    assert_eq!(mounts[1].mount_point, "/mnt/data");
    assert_eq!(mounts[1].device, "sda1");

    // Distinct /home device & fsid must NOT be deduplicated.
    f.proc(
        "mounts",
        "/dev/nvme0n1p2 / ext4 rw 0 0\n/dev/nvme0n1p3 /home ext4 rw 0 0\n",
    );
    let mut distinct =
        f.sampler()
            .with_mount_stat_provider(move |mp: &Path| match mp.to_str()? {
                "/" => Some(stat(500_000_000_000, 200_000_000_000, 10)),
                "/home" => Some(stat(1_000_000_000_000, 580_000_000_000, 11)),
                _ => None,
            });
    let mounts2 = distinct.sample().storage.unwrap().mounts;
    assert_eq!(mounts2.len(), 2);
    assert_eq!(mounts2[0].mount_point, "/");
    assert_eq!(mounts2[1].mount_point, "/home");
}

#[test]
fn sensors_merge_hwmon_and_thermal_zone_with_symlinks_negatives_and_ordering() {
    let f = TelemetryFixture::new();
    f.sys_files(
        "class/hwmon/hwmon0",
        &[
            ("name", "k10temp\n"),
            ("temp1_label", "Tccd1\n"),
            ("temp1_input", "49000\n"),
            ("temp2_label", "Tctl\n"),
            ("temp2_input", "52500\n"),
        ],
    );
    f.sys_files(
        "class/hwmon/hwmon1",
        &[
            ("name", "nvme\n"),
            ("temp1_label", "Composite\n"),
            ("temp1_input", "38000\n"),
        ],
    );
    f.sys_files(
        "devices/thermal_zone2",
        &[("type", "x86_pkg_temp"), ("temp", "50000")],
    );
    f.sys_dir("class/thermal");
    symlink(
        f.sys_root.join("devices/thermal_zone2"),
        f.sys_root.join("class/thermal/thermal_zone2"),
    )
    .unwrap();
    f.add_thermal_zone(3, "invalid", "bad reading");
    f.add_thermal_zone(10, "battery", "-1500");

    let snap = f.sampler().sample();
    let zones: Vec<_> = snap
        .temperatures
        .iter()
        .map(|z| (z.zone, z.kind.as_str(), z.temperature_millicelsius))
        .collect();
    assert_eq!(
        zones,
        [(2, "x86_pkg_temp", 50_000), (10, "battery", -1_500)]
    );
    let sensors: Vec<_> = snap
        .sensors
        .iter()
        .map(|s| (s.label.as_str(), s.category, s.temperature_millicelsius))
        .collect();
    assert_eq!(
        sensors,
        [
            ("CPU", ThermalCategory::Cpu, 52_500),
            ("NVMe", ThermalCategory::Nvme, 38_000),
            ("Battery", ThermalCategory::Battery, -1_500),
        ]
    );
}

#[test]
fn timestamp_bucketing_handles_jitter_missed_ticks_suspend_gaps_and_short_intervals() {
    let f = TelemetryFixture::new();
    let t0 = Instant::now();
    let mut sampler = f.sampler();

    // Sub-5ms early/late timer wakeups around exact 1s ticks quantize cleanly with zero missing buckets.
    let offsets_ms: &[i64] = &[
        0, -2, 3, -1, 4, -3, 1, -2, 2, -4, 3, -1, 0, -3, 2, -2, 4, -1, 1, -2,
    ];
    let (mut busy, mut idle, mut last) = (100_u64, 900_u64, None);
    for (sec, &jitter_ms) in offsets_ms.iter().enumerate() {
        f.proc("stat", format!("cpu {busy} 0 0 {idle} 0 0 0 0\n"));
        let target_ms = (sec as i64 * 1000 + jitter_ms).max(0) as u64;
        last = Some(sampler.sample_at(t0 + Duration::from_millis(target_ms)));
        busy += 40;
        idle += 60;
    }
    let win60 = last.unwrap().history.unwrap().window_60s;
    assert_eq!(win60.latest_bucket_id, Some(19));
    assert_eq!(win60.cpu_percent.len(), 20);
    assert_eq!(win60.cpu_percent[0], None);
    assert!(win60.cpu_percent[1..].iter().all(|v| *v == Some(40.0)));

    // Real missed tick (skipping t=20s -> t=21.002s) leaves bucket 20 as None.
    f.proc("stat", format!("cpu {busy} 0 0 {idle} 0 0 0 0\n"));
    let win_miss = sampler
        .sample_at(t0 + Duration::from_millis(21_002))
        .history
        .unwrap()
        .window_60s;
    assert_eq!(win_miss.latest_bucket_id, Some(21));
    assert_eq!(win_miss.cpu_percent[20], None);
    assert_eq!(win_miss.cpu_percent[21], Some(40.0));

    // 120s suspend/resume jump evicts 60s window, leaves explicit None gaps in 5m window, and recovers cleanly.
    let (mut suspend, mut busy, mut idle) = (f.sampler(), 0_u64, 0_u64);
    for sec in 0..=9 {
        f.proc("stat", format!("cpu {busy} 0 0 {idle} 0 0 0 0\n"));
        let _ = suspend.sample_at(t0 + Duration::from_secs(sec));
        busy += 50;
        idle += 50;
    }
    f.proc(
        "stat",
        format!("cpu {} 0 0 {} 0 0 0 0\n", busy + 6000, idle + 6000),
    );
    let resume = suspend.sample_at(t0 + Duration::from_secs(129));
    assert_eq!(resume.cpu_usage_percent, None);
    let hist = resume.history.unwrap();
    assert_eq!(hist.window_60s.cpu_percent, [None]);
    assert_eq!(hist.window_5m.cpu_percent.len(), 26);
    assert_eq!(hist.window_5m.cpu_percent[0], Some(50.0));
    assert_eq!(hist.window_5m.cpu_percent[1], Some(50.0));
    assert!(
        hist.window_5m.cpu_percent[2..25]
            .iter()
            .all(Option::is_none)
    );
    assert_eq!(hist.window_5m.cpu_percent[25], None);

    f.proc(
        "stat",
        format!("cpu {} 0 0 {} 0 0 0 0\n", busy + 6080, idle + 6020),
    );
    let recovered = suspend.sample_at(t0 + Duration::from_secs(130));
    assert_eq!(recovered.cpu_usage_percent, Some(80.0));
    assert_eq!(
        recovered.history.unwrap().window_60s.cpu_percent,
        [None, Some(80.0)]
    );

    // Zero and sub-millisecond poll intervals never panic and still advance buckets.
    for interval in [Duration::ZERO, Duration::from_micros(500)] {
        f.proc("stat", "cpu 100 0 0 900 0 0 0 0\n");
        let mut short = f.sampler().with_poll_interval(interval);
        assert!(short.sample_at(t0).history.is_some());
        f.proc("stat", "cpu 150 0 0 950 0 0 0 0\n");
        let s2 = short.sample_at(t0 + Duration::from_secs(1));
        assert_eq!(s2.cpu_usage_percent, Some(50.0));
        assert_eq!(s2.history.unwrap().window_60s.latest_bucket_id, Some(1));
    }
}

#[tokio::test]
async fn new_source_only_triggers_initial_source_baseline() {
    let dir = tempfile::tempdir().unwrap();
    let (paths, hub) = fixture(&dir);
    let proc_root = dir.path().join("proc");
    let _handle = SystemServices::install_with_options(
        &hub,
        &paths,
        SystemOptions {
            pulse: None,
            system_bus: SystemBusAddress::Disabled,
            proc_root: proc_root.clone(),
            sys_root: dir.path().join("sys"),
            backlight_root: dir.path().join("backlight"),
        },
    );
    let (id, out) = client(&hub).await;
    let initial = subscribe(&hub, id, &out, "system.telemetry").await;
    assert_eq!(initial["cpu_usage_percent"], json!(null));
    assert!(initial.get("poll_interval_ms").is_none());

    fs::create_dir_all(&proc_root).unwrap();
    fs::write(proc_root.join("uptime"), "3600.0 7200.0\n").unwrap();
    let ServerMessage::Notification { params, .. } = receive(&out).await else {
        panic!("expected topic.update for new telemetry source");
    };
    assert_eq!(params["topic"], "system.telemetry");
    assert_eq!(params["source_baseline"], true);
    assert_eq!(params["data"]["cpu"]["uptime_seconds"], 3600);
    assert_eq!(params["data"]["poll_interval_ms"], 1000);
}

#[test]
fn high_load_full_15m_snapshot_and_update_stay_within_bus_frame_budget() {
    let f = TelemetryFixture::new();
    for core in 0..64 {
        f.sys(
            &format!("devices/system/cpu/cpu{core}/cpufreq/scaling_cur_freq"),
            "3850000",
        );
    }
    f.proc(
        "cpuinfo",
        "processor\t: 0\nmodel name\t: AMD EPYC 9554 64-Core Processor\n",
    );
    f.proc("loadavg", "12.48 11.20 10.05 8/1024 9999\n");
    f.proc("uptime", "864000.0 9999999.0\n");
    f.proc("meminfo", "MemTotal: 134217728 kB\nMemAvailable: 83886080 kB\nCached: 20971520 kB\nBuffers: 2097152 kB\nSReclaimable: 4194304 kB\nSwapTotal: 16777216 kB\nSwapFree: 14680064 kB\n");
    for card in 0..4 {
        let busy = format!("{}", 20 + card * 15);
        let uevent = format!("DRIVER=amdgpu\nPCI_SLOT_NAME=0000:0{card}:00.0\n");
        let product = format!("Radeon Pro W7900 #{card}");
        f.sys_files(
            &format!("class/drm/card{card}/device"),
            &[
                ("uevent", &uevent),
                ("product_name", &product),
                ("gpu_busy_percent", &busy),
                ("mem_info_vram_used", "8589934592"),
                ("mem_info_vram_total", "48318382080"),
                ("pp_dpm_sclk", "1: 2200Mhz *\n"),
                ("hwmon/hwmon0/temp1_input", "62000"),
                ("hwmon/hwmon0/power1_average", "185000000"),
            ],
        );
    }
    for idx in 0..8 {
        f.set_link(&format!("eth{idx}"), "up");
        f.add_thermal_zone(
            idx,
            &format!("zone_kind_{idx}"),
            &format!("{}", 40_000 + idx * 500),
        );
    }
    for idx in 0..12 {
        let name = ["k10temp", "amdgpu", "nvme", "BAT0"]
            .get(idx)
            .copied()
            .unwrap_or("acpi_sensor");
        f.sys(
            &format!("class/hwmon/hwmon{idx}/name"),
            format!("{name}_{idx}"),
        );
        f.sys(
            &format!("class/hwmon/hwmon{idx}/temp1_input"),
            format!("{}", 35_000 + idx * 1000),
        );
    }
    for d in 0..4 {
        f.sys_dir(&format!("class/block/nvme{d}n1/slaves"));
    }
    let mount_paths = [
        "/", "/home", "/mnt/a", "/mnt/b", "/mnt/c", "/mnt/d", "/mnt/e", "/mnt/f",
    ];
    let mounts_txt: String = mount_paths
        .iter()
        .enumerate()
        .map(|(i, mp)| format!("/dev/nvme0n1p{} {mp} ext4 rw 0 0\n", i + 1))
        .collect();
    let mount_stats: HashMap<String, MountStat> = mount_paths
        .iter()
        .enumerate()
        .map(|(i, &mp)| {
            (
                mp.to_owned(),
                MountStat {
                    total_bytes: 2_000_000_000_000,
                    available_bytes: 800_000_000_000,
                    filesystem_id: Some((i + 1) as u64),
                },
            )
        })
        .collect();
    f.proc("mounts", mounts_txt);

    let t0 = Instant::now();
    let mut sampler = f
        .sampler()
        .with_mount_stat_provider(move |p| p.to_str().and_then(|s| mount_stats.get(s).copied()));
    let net_names: Vec<String> = (0..8).map(|i| format!("eth{i}")).collect();
    let mut latest = None;
    for sec in 0..=900_u64 {
        if sec < 840 && sec % 5 != 0 {
            continue;
        }
        let mut stat = format!("cpu {} 0 {} {} 0 0 0 0\n", sec * 400, sec * 100, sec * 500);
        for core in 0..64_u64 {
            let load = 20 + (core % 50);
            stat.push_str(&format!(
                "cpu{core} {} 0 0 {} 0 0 0 0\n",
                sec * load,
                sec * (100 - load)
            ));
        }
        f.proc("stat", stat);
        let net_rows: Vec<_> = net_names
            .iter()
            .enumerate()
            .map(|(i, n)| {
                (
                    n.as_str(),
                    sec * (100_000 + i as u64 * 10_000),
                    sec * (50_000 + i as u64 * 5_000),
                )
            })
            .collect();
        f.write_net_dev(&net_rows);
        f.proc(
            "diskstats",
            (0..4_u64)
                .map(|d| {
                    format!(
                        "259 {d} nvme{d}n1 1 0 {} 1 1 0 {} 1 0 0 0\n",
                        sec * 2048,
                        sec * 1024
                    )
                })
                .collect::<String>(),
        );
        latest = Some(sampler.sample_at(t0 + Duration::from_secs(sec)));
    }

    let snapshot = latest.unwrap();
    let hist = snapshot.history.as_ref().unwrap();
    assert_eq!(hist.window_60s.latest_bucket_id, Some(900));
    assert_eq!(hist.window_5m.latest_bucket_id, Some(180));
    assert_eq!(hist.window_15m.latest_bucket_id, Some(60));
    for win in [&hist.window_60s, &hist.window_5m, &hist.window_15m] {
        assert_eq!(win.cpu_percent.len(), 60);
        assert_eq!(win.aggregate_net_rx_bytes_per_sec.len(), 60);
        assert_eq!(win.aggregate_net_tx_bytes_per_sec.len(), 60);
    }
    let net = snapshot.network.as_ref().unwrap();
    assert_eq!(
        snapshot.cpu.as_ref().unwrap().per_core_usage_percent.len(),
        64
    );
    assert_eq!(snapshot.gpus.len(), 4);
    assert_eq!(net.interfaces.len(), 8);
    assert_eq!(net.aggregate.as_ref().unwrap().active_interface_count, 8);
    assert_eq!(snapshot.storage.as_ref().unwrap().mounts.len(), 8);

    let data = serde_json::to_value(&snapshot).unwrap();
    let topic = TopicName::try_new("system.telemetry").unwrap();
    let encoded_snapshot = encode_line(&ServerMessage::Ok {
        id: RequestId::try_number(19).unwrap(),
        result: serde_json::to_value(TopicSnapshot {
            daemon_instance_id: "daemon-budget-check".into(),
            topic_instance_id: 18,
            topic: topic.clone(),
            revision: 901,
            data: data.clone(),
        })
        .unwrap(),
    })
    .unwrap();
    let encoded_update = encode_line(&ServerMessage::Notification {
        method: methods::TOPIC_UPDATE.to_owned(),
        params: serde_json::to_value(TopicUpdate {
            daemon_instance_id: "daemon-budget-check".into(),
            topic_instance_id: 18,
            topic,
            revision: 902,
            source_baseline: false,
            data,
        })
        .unwrap(),
    })
    .unwrap();

    let limits = BusLimits::default();
    assert!(
        encoded_snapshot.len() < 32 * 1024,
        "TopicSnapshot too large: {}B (MAX={MAX_FRAME_BYTES})",
        encoded_snapshot.len()
    );
    assert!(
        encoded_update.len() < 32 * 1024,
        "TopicUpdate too large: {}B (MAX={MAX_FRAME_BYTES})",
        encoded_update.len()
    );
    assert!(encoded_update.len() * 60 < limits.max_queued_bytes);
}

#[test]
fn aggregate_network_sums_independently_handles_resets_hotplug_all_down_and_preserves_legacy_fields()
 {
    let f = TelemetryFixture::new();
    f.set_link("lo", "unknown");
    f.set_link("enp4s0", "up");
    f.set_link("wlan0", "up");
    let t0 = Instant::now();
    let mut sampler = f.sampler();

    // Tick 0: initial baseline excludes lo and emits None rates (never fabricated 0).
    f.write_net_dev(&[
        ("lo", 999_999, 999_999),
        ("enp4s0", 10_000, 2_000),
        ("wlan0", 5_000, 1_000),
    ]);
    let n0 = sampler.sample_at(t0).network.unwrap();
    let a0 = n0.aggregate.unwrap();
    assert_eq!(n0.interfaces.len(), 2);
    assert_eq!(n0.rx_bytes_per_sec, None);
    assert_eq!(n0.session_rx_bytes, 0);
    assert_eq!(a0.active_interface_count, 2);
    assert_eq!(a0.active_interfaces, ["enp4s0", "wlan0"]);
    assert_eq!(a0.rx_bytes_per_sec, None);
    assert_eq!(a0.tx_bytes_per_sec, None);
    assert_eq!(a0.session_rx_bytes, 0);
    assert_eq!(a0.session_tx_bytes, 0);

    // Tick 1: both NICs active -> legacy tracks single active NIC (enp4s0), aggregate sums both.
    f.write_net_dev(&[
        ("lo", 1_500_000, 1_500_000),
        ("enp4s0", 14_000, 3_000),
        ("wlan0", 6_500, 1_500),
    ]);
    let n1 = sampler
        .sample_at(t0 + Duration::from_secs(1))
        .network
        .unwrap();
    let a1 = n1.aggregate.unwrap();
    assert_eq!(n1.active_interface.as_deref(), Some("enp4s0"));
    assert_eq!(n1.rx_bytes_per_sec, Some(4_000));
    assert_eq!(n1.tx_bytes_per_sec, Some(1_000));
    assert_eq!(n1.session_rx_bytes, 4_000);
    assert_eq!(n1.session_tx_bytes, 1_000);
    assert_eq!(a1.active_interface_count, 2);
    assert_eq!(a1.rx_bytes_per_sec, Some(5_500));
    assert_eq!(a1.tx_bytes_per_sec, Some(1_500));
    assert_eq!(a1.session_rx_bytes, 5_500);
    assert_eq!(a1.session_tx_bytes, 1_500);

    // Tick 2: enp4s0 resets RX -> active_interface switches to wlan0 with wlan0's own session totals;
    // legacy history emits None gap while aggregate history stays continuous.
    f.write_net_dev(&[
        ("lo", 1_600_000, 1_600_000),
        ("enp4s0", 100, 3_800),
        ("wlan0", 8_500, 1_900),
    ]);
    let s2 = sampler.sample_at(t0 + Duration::from_secs(2));
    let n2 = s2.network.unwrap();
    let a2 = n2.aggregate.unwrap();
    assert_eq!(n2.active_interface.as_deref(), Some("wlan0"));
    assert_eq!(n2.session_rx_bytes, 3_500);
    assert_eq!(n2.session_tx_bytes, 900);
    assert_eq!(a2.rx_bytes_per_sec, Some(2_000));
    assert_eq!(a2.tx_bytes_per_sec, Some(1_200));
    let h2 = s2.history.unwrap().window_60s;
    assert_eq!(h2.net_rx_bytes_per_sec, [None, Some(4_000), None]);
    assert_eq!(
        h2.aggregate_net_rx_bytes_per_sec,
        [None, Some(5_500), Some(2_000)]
    );
    assert_eq!(
        h2.aggregate_net_tx_bytes_per_sec,
        [None, Some(1_500), Some(1_200)]
    );

    // Tick 3: both NICs reset RX -> RX None while per-interface session totals survive.
    f.write_net_dev(&[
        ("lo", 1_700_000, 1_700_000),
        ("enp4s0", 10, 4_000),
        ("wlan0", 20, 2_100),
    ]);
    let n3 = sampler
        .sample_at(t0 + Duration::from_secs(3))
        .network
        .unwrap();
    let a3 = n3.aggregate.unwrap();
    assert_eq!(n3.rx_bytes_per_sec, None);
    assert_eq!(n3.session_rx_bytes, 3_500);
    assert_eq!(a3.rx_bytes_per_sec, None);
    assert_eq!(a3.tx_bytes_per_sec, Some(400));

    // Tick 4 & 5: all links down on 1s interval -> Some(0); suspend gap while down -> None.
    f.set_link("enp4s0", "down");
    f.set_link("wlan0", "down");
    f.write_net_dev(&[
        ("lo", 1_800_000, 1_800_000),
        ("enp4s0", 10, 4_000),
        ("wlan0", 20, 2_100),
    ]);
    let a4 = sampler
        .sample_at(t0 + Duration::from_secs(4))
        .network
        .unwrap()
        .aggregate
        .unwrap();
    assert_eq!(a4.active_interface_count, 0);
    assert!(a4.active_interfaces.is_empty());
    assert_eq!(a4.rx_bytes_per_sec, Some(0));
    assert_eq!(a4.tx_bytes_per_sec, Some(0));
    let a5 = sampler
        .sample_at(t0 + Duration::from_secs(40))
        .network
        .unwrap()
        .aggregate
        .unwrap();
    assert_eq!(a5.active_interface_count, 0);
    assert_eq!(a5.rx_bytes_per_sec, None);
    assert_eq!(a5.tx_bytes_per_sec, None);

    // Tick 6-8: remove all non-loopback NICs, re-add enp4s0 with large counters -> zero spike then clean delta.
    f.write_net_dev(&[("lo", 2_000_000, 2_000_000)]);
    assert!(
        sampler
            .sample_at(t0 + Duration::from_secs(41))
            .network
            .is_none()
    );
    f.set_link("enp4s0", "up");
    f.write_net_dev(&[
        ("lo", 2_100_000, 2_100_000),
        ("enp4s0", 99_000_000, 88_000_000),
    ]);
    let a7 = sampler
        .sample_at(t0 + Duration::from_secs(42))
        .network
        .unwrap()
        .aggregate
        .unwrap();
    assert_eq!(a7.active_interface_count, 1);
    assert_eq!(a7.rx_bytes_per_sec, None);
    assert_eq!(a7.tx_bytes_per_sec, None);
    f.write_net_dev(&[
        ("lo", 2_200_000, 2_200_000),
        ("enp4s0", 99_005_000, 88_001_000),
    ]);
    let a8 = sampler
        .sample_at(t0 + Duration::from_secs(43))
        .network
        .unwrap()
        .aggregate
        .unwrap();
    assert_eq!(a8.rx_bytes_per_sec, Some(5_000));
    assert_eq!(a8.tx_bytes_per_sec, Some(1_000));
}
