use crate::local_engine::resolve_default_data_dir;
use crate::MutexExt;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const BUNDLED_LOOPMIDI_SETUP: &[u8] = include_bytes!("../assets/loopMIDISetup.exe");
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 检测本机是否已安装 loopMIDI.exe
#[cfg(windows)]
fn find_installed_loopmidi() -> Option<PathBuf> {
    let mut candidates = vec![
        PathBuf::from(r"C:\Program Files (x86)\Tobias Erichsen\loopMIDI\loopMIDI.exe"),
        PathBuf::from(r"C:\Program Files\Tobias Erichsen\loopMIDI\loopMIDI.exe"),
    ];
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local_app).join("Programs").join("loopMIDI").join("loopMIDI.exe"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

#[cfg(not(windows))]
fn find_installed_loopmidi() -> Option<PathBuf> {
    None
}

/* ===================== Windows winmm.dll 原生 MIDI FFI ===================== */

#[cfg(windows)]
mod winmm {
    use std::ffi::c_void;

    pub type HMIDIOUT = *mut c_void;
    pub type MMRESULT = u32;

    #[repr(C)]
    #[derive(Clone)]
    pub struct MidiOutCapsW {
        pub w_mid: u16,
        pub w_pid: u16,
        pub v_driver_version: u32,
        pub sz_pname: [u16; 32],
        pub w_technology: u16,
        pub w_voices: u16,
        pub w_notes: u16,
        pub w_channel_mask: u16,
        pub dw_support: u32,
    }

    #[link(name = "winmm")]
    extern "system" {
        pub fn midiOutGetNumDevs() -> u32;
        pub fn midiOutGetDevCapsW(u_device_id: usize, pmoc: *mut MidiOutCapsW, cbmoc: u32) -> MMRESULT;
        pub fn midiOutOpen(
            phmo: *mut HMIDIOUT,
            u_device_id: u32,
            dw_callback: usize,
            dw_instance: usize,
            fdw_open: u32,
        ) -> MMRESULT;
        pub fn midiOutShortMsg(hmo: HMIDIOUT, dw_msg: u32) -> MMRESULT;
        pub fn midiOutReset(hmo: HMIDIOUT) -> MMRESULT;
        pub fn midiOutClose(hmo: HMIDIOUT) -> MMRESULT;
    }

    pub struct NativeMidiOut {
        handle: HMIDIOUT,
    }

    // WinMM 句柄仅在单播放线程独占持有并释放
    unsafe impl Send for NativeMidiOut {}

    impl NativeMidiOut {
        pub fn open(device_id: u32) -> Result<Self, String> {
            let mut handle: HMIDIOUT = std::ptr::null_mut();
            let res = unsafe { midiOutOpen(&mut handle, device_id, 0, 0, 0) };
            if res != 0 || handle.is_null() {
                return Err(format!("打开 MIDI 输出设备 #{device_id} 失败 (错误码 {res})"));
            }
            Ok(Self { handle })
        }

        pub fn send_short(&self, status: u8, data1: u8, data2: u8) {
            let msg: u32 = (status as u32) | ((data1 as u32) << 8) | ((data2 as u32) << 16);
            unsafe {
                let _ = midiOutShortMsg(self.handle, msg);
            }
        }

        /// 向全部 16 个通道发送 All Sound Off + All Notes Off，防止切歌/暂停时游戏内卡音
        pub fn all_notes_off(&self) {
            for ch in 0u8..16 {
                self.send_short(0xB0 | ch, 123, 0);
                self.send_short(0xB0 | ch, 120, 0);
            }
            unsafe {
                let _ = midiOutReset(self.handle);
            }
        }
    }

    impl Drop for NativeMidiOut {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                self.all_notes_off();
                unsafe {
                    let _ = midiOutClose(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }

    pub fn list_devices() -> Vec<(u32, String)> {
        let count = unsafe { midiOutGetNumDevs() };
        let mut out = Vec::new();
        for id in 0..count {
            let mut caps: MidiOutCapsW = unsafe { std::mem::zeroed() };
            let res = unsafe {
                midiOutGetDevCapsW(
                    id as usize,
                    &mut caps,
                    std::mem::size_of::<MidiOutCapsW>() as u32,
                )
            };
            if res == 0 {
                let len = caps.sz_pname.iter().position(|&c| c == 0).unwrap_or(32);
                let name = String::from_utf16_lossy(&caps.sz_pname[..len]).trim().to_string();
                out.push((id, if name.is_empty() { format!("MIDI Device #{id}") } else { name }));
            }
        }
        out
    }
}

#[cfg(not(windows))]
mod winmm {
    pub struct NativeMidiOut;
    impl NativeMidiOut {
        pub fn open(_device_id: u32) -> Result<Self, String> {
            Err("当前仅支持 Windows 实时 MIDI 输出".to_string())
        }
        pub fn send_short(&self, _status: u8, _data1: u8, _data2: u8) {}
        pub fn all_notes_off(&self) {}
    }
    pub fn list_devices() -> Vec<(u32, String)> {
        Vec::new()
    }
}

/* ===================== 公开数据结构 ===================== */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiDeviceItem {
    pub id: u32,
    pub name: String,
    pub is_virtual: bool,
    pub is_synth: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiTrackInfo {
    pub index: usize,
    pub name: String,
    pub instrument: String,
    pub channel: u8,
    pub is_percussion: bool,
    pub note_count: usize,
    pub min_note: u8,
    pub max_note: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiSongInfo {
    pub id: String,
    pub title: String,
    pub filename: String,
    pub source: String, // builtin | custom | rust
    pub duration_ms: u64,
    pub bpm: u32,
    pub note_count: usize,
    pub tracks: Vec<MidiTrackInfo>,
    pub exported_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiPlaybackStatus {
    pub playing: bool,
    pub paused: bool,
    pub song_id: Option<String>,
    pub song_title: Option<String>,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub device_id: Option<u32>,
    pub device_name: Option<String>,
    pub speed: f32,
    pub transpose: i8,
    pub loop_mode: String, // none | single | playlist
    pub clamp_rust_range: bool,
    pub enabled_tracks: Vec<usize>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiOverviewResponse {
    pub ok: bool,
    pub devices: Vec<MidiDeviceItem>,
    pub has_virtual_port: bool,
    pub loopmidi_installed: bool,
    pub loopmidi_bundled: bool,
    pub rust_instruments_dir: Option<String>,
    pub custom_rust_dir: String,
    pub songs: Vec<MidiSongInfo>,
    pub playback: MidiPlaybackStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct MidiConfigFile {
    pub preferred_device_name: Option<String>,
    pub custom_rust_dir: String,
    #[serde(default = "default_one_f32")]
    pub speed: f32,
    #[serde(default)]
    pub transpose: i8,
    #[serde(default = "default_loop_none")]
    pub loop_mode: String,
    #[serde(default = "default_true")]
    pub clamp_rust_range: bool,
}

fn default_one_f32() -> f32 {
    1.0
}
fn default_loop_none() -> String {
    "none".to_string()
}
fn default_true() -> bool {
    true
}

/* ===================== 纯 Rust 标准 MIDI (SMF) 解析器与写入器 ===================== */

#[derive(Debug, Clone)]
struct ParsedEvent {
    time_ms: u64,
    tick: u64,
    track: usize,
    status: u8,
    data1: u8,
    data2: u8,
}

#[derive(Debug, Clone)]
struct TempoPoint {
    tick: u64,
    us_per_quarter: u32,
}

#[derive(Debug, Clone)]
struct ParsedMidi {
    ticks_per_quarter: u16,
    bpm: u32,
    duration_ms: u64,
    note_count: usize,
    tracks: Vec<MidiTrackInfo>,
    events: Vec<ParsedEvent>,
    tempos: Vec<TempoPoint>,
}

fn gm_program_name(program: u8) -> &'static str {
    match program {
        0..=7 => "钢琴 / 键盘",
        8..=15 => "木琴 / 钟琴",
        16..=23 => "风琴 / 手风琴",
        24..=31 => "吉他",
        32..=39 => "贝斯",
        40..=47 => "弦乐",
        48..=55 => "合奏弦乐",
        56..=63 => "铜管 / 小号",
        64..=71 => "萨克斯 / 簧管",
        72..=79 => "笛子 / 排箫",
        80..=95 => "合成主音",
        96..=111 => "氛围 / 民乐",
        112..=127 => "打击 / 音效",
        _ => "乐器",
    }
}

fn read_u16_be(data: &[u8], pos: &mut usize) -> Result<u16, String> {
    if *pos + 2 > data.len() {
        return Err("MIDI 数据不完整".to_string());
    }
    let v = u16::from_be_bytes([data[*pos], data[*pos + 1]]);
    *pos += 2;
    Ok(v)
}

fn read_u32_be(data: &[u8], pos: &mut usize) -> Result<u32, String> {
    if *pos + 4 > data.len() {
        return Err("MIDI 数据不完整".to_string());
    }
    let v = u32::from_be_bytes([data[*pos], data[*pos + 1], data[*pos + 2], data[*pos + 3]]);
    *pos += 4;
    Ok(v)
}

fn read_vlq(data: &[u8], pos: &mut usize) -> Result<u32, String> {
    let mut val = 0u32;
    for _ in 0..4 {
        if *pos >= data.len() {
            return Err("MIDI 可变长整数越界".to_string());
        }
        let b = data[*pos];
        *pos += 1;
        val = (val << 7) | u32::from(b & 0x7F);
        if b & 0x80 == 0 {
            return Ok(val);
        }
    }
    Ok(val)
}

fn write_vlq(buf: &mut Vec<u8>, mut val: u32) {
    let mut tmp = [0u8; 5];
    let mut i = 0;
    tmp[i] = (val & 0x7F) as u8;
    i += 1;
    val >>= 7;
    while val > 0 && i < 5 {
        tmp[i] = ((val & 0x7F) as u8) | 0x80;
        i += 1;
        val >>= 7;
    }
    while i > 0 {
        i -= 1;
        buf.push(tmp[i]);
    }
}

fn parse_smf(data: &[u8]) -> Result<ParsedMidi, String> {
    let mut pos = 0usize;
    if data.len() < 14 || &data[0..4] != b"MThd" {
        return Err("不是有效的标准 MIDI (.mid) 文件".to_string());
    }
    pos += 4;
    let hdr_len = read_u32_be(data, &mut pos)? as usize;
    if hdr_len < 6 || pos + hdr_len > data.len() {
        return Err("MIDI 文件头损坏".to_string());
    }
    let _format = read_u16_be(data, &mut pos)?;
    let num_tracks = read_u16_be(data, &mut pos)? as usize;
    let division = read_u16_be(data, &mut pos)?;
    pos = 8 + hdr_len;

    if division & 0x8000 != 0 || division == 0 {
        return Err("暂不支持 SMPTE 帧率格式 MIDI".to_string());
    }
    let tpq = division;

    let mut tempos: Vec<TempoPoint> = vec![TempoPoint {
        tick: 0,
        us_per_quarter: 500_000, // 默认 120 BPM
    }];

    struct RawEvt {
        tick: u64,
        track: usize,
        status: u8,
        data1: u8,
        data2: u8,
    }

    let mut raw_events: Vec<RawEvt> = Vec::new();
    let mut tracks_meta: Vec<MidiTrackInfo> = Vec::new();

    for t_idx in 0..num_tracks {
        if pos + 8 > data.len() {
            break;
        }
        // 跳过非 MTrk 扩展块
        while pos + 8 <= data.len() && &data[pos..pos + 4] != b"MTrk" {
            pos += 4;
            let skip = read_u32_be(data, &mut pos)? as usize;
            pos = (pos + skip).min(data.len());
        }
        if pos + 8 > data.len() || &data[pos..pos + 4] != b"MTrk" {
            break;
        }
        pos += 4;
        let trk_len = read_u32_be(data, &mut pos)? as usize;
        let trk_end = (pos + trk_len).min(data.len());

        let mut tick = 0u64;
        let mut running_status = 0u8;
        let mut trk_name = String::new();
        let mut note_count = 0usize;
        let mut min_note = 127u8;
        let mut max_note = 0u8;
        let mut first_channel: Option<u8> = None;
        let mut program: Option<u8> = None;

        while pos < trk_end {
            let delta = match read_vlq(data, &mut pos) {
                Ok(d) => d as u64,
                Err(_) => break,
            };
            tick += delta;
            if pos >= trk_end {
                break;
            }

            let peek = data[pos];
            let status = if peek & 0x80 != 0 {
                pos += 1;
                if peek < 0xF0 {
                    running_status = peek;
                }
                peek
            } else {
                if running_status == 0 {
                    break;
                }
                running_status
            };

            if status == 0xFF {
                if pos >= trk_end {
                    break;
                }
                let meta_type = data[pos];
                pos += 1;
                let meta_len = match read_vlq(data, &mut pos) {
                    Ok(l) => l as usize,
                    Err(_) => break,
                };
                if pos + meta_len > trk_end {
                    break;
                }
                let slice = &data[pos..pos + meta_len];
                if meta_type == 0x03 && trk_name.is_empty() {
                    let s = String::from_utf8_lossy(slice).trim().to_string();
                    if !s.is_empty() {
                        trk_name = s;
                    }
                } else if meta_type == 0x51 && meta_len == 3 {
                    let us = ((slice[0] as u32) << 16) | ((slice[1] as u32) << 8) | (slice[2] as u32);
                    if us > 10_000 {
                        tempos.push(TempoPoint {
                            tick,
                            us_per_quarter: us,
                        });
                    }
                }
                pos += meta_len;
            } else if status == 0xF0 || status == 0xF7 {
                let sysex_len = match read_vlq(data, &mut pos) {
                    Ok(l) => l as usize,
                    Err(_) => break,
                };
                pos = (pos + sysex_len).min(trk_end);
            } else {
                let kind = status & 0xF0;
                let ch = status & 0x0F;
                match kind {
                    0x80 | 0x90 | 0xA0 | 0xB0 | 0xE0 => {
                        if pos + 2 > trk_end {
                            break;
                        }
                        let d1 = data[pos] & 0x7F;
                        let d2 = data[pos + 1] & 0x7F;
                        pos += 2;
                        if kind == 0x90 && d2 > 0 {
                            note_count += 1;
                            if d1 < min_note {
                                min_note = d1;
                            }
                            if d1 > max_note {
                                max_note = d1;
                            }
                            if first_channel.is_none() {
                                first_channel = Some(ch);
                            }
                        }
                        raw_events.push(RawEvt {
                            tick,
                            track: t_idx,
                            status,
                            data1: d1,
                            data2: d2,
                        });
                    }
                    0xC0 | 0xD0 => {
                        if pos + 1 > trk_end {
                            break;
                        }
                        let d1 = data[pos] & 0x7F;
                        pos += 1;
                        if kind == 0xC0 && program.is_none() {
                            program = Some(d1);
                        }
                        raw_events.push(RawEvt {
                            tick,
                            track: t_idx,
                            status,
                            data1: d1,
                            data2: 0,
                        });
                    }
                    _ => {
                        break;
                    }
                }
            }
        }

        pos = trk_end;
        if note_count > 0 {
            let ch = first_channel.unwrap_or(0);
            let is_percussion = ch == 9;
            let inst_label = if is_percussion {
                "架子鼓 / 打击乐".to_string()
            } else {
                gm_program_name(program.unwrap_or(0)).to_string()
            };
            let display_name = if !trk_name.is_empty() {
                trk_name
            } else if is_percussion {
                format!("音轨 {} · 打击乐", t_idx + 1)
            } else {
                format!("音轨 {} · {}", t_idx + 1, inst_label)
            };
            tracks_meta.push(MidiTrackInfo {
                index: t_idx,
                name: display_name,
                instrument: inst_label,
                channel: ch,
                is_percussion,
                note_count,
                min_note,
                max_note,
            });
        }
    }

    if tracks_meta.is_empty() {
        return Err("该 MIDI 文件中没有可演奏的音符轨道".to_string());
    }

    // 整理全局 Tempo 曲线（按 tick 排序去重，保留同一 tick 最后一个设定值）
    tempos.sort_by_key(|t| t.tick);
    let mut clean_tempos: Vec<TempoPoint> = Vec::new();
    for tp in tempos {
        if let Some(last) = clean_tempos.last_mut() {
            if last.tick == tp.tick {
                last.us_per_quarter = tp.us_per_quarter;
                continue;
            }
        }
        clean_tempos.push(tp);
    }

    // 预计算每个 tempo 段起点对应的绝对毫秒数
    let mut tempo_ms: Vec<(u64, u64, u32)> = Vec::with_capacity(clean_tempos.len());
    let mut acc_us = 0u128;
    let mut prev_tick = 0u64;
    let mut prev_us_pq = 500_000u32;
    for tp in &clean_tempos {
        let dt = tp.tick.saturating_sub(prev_tick) as u128;
        acc_us += dt * (prev_us_pq as u128) / (tpq as u128);
        tempo_ms.push((tp.tick, (acc_us / 1000) as u64, tp.us_per_quarter));
        prev_tick = tp.tick;
        prev_us_pq = tp.us_per_quarter;
    }

    let tick_to_ms = |t: u64| -> u64 {
        let idx = match tempo_ms.binary_search_by_key(&t, |x| x.0) {
            Ok(i) => i,
            Err(i) => i.saturating_sub(1),
        };
        let (base_tick, base_ms, us_pq) = tempo_ms[idx];
        let dt = t.saturating_sub(base_tick) as u128;
        base_ms + ((dt * (us_pq as u128)) / ((tpq as u128) * 1000)) as u64
    };

    raw_events.sort_by_key(|e| e.tick);
    let mut events: Vec<ParsedEvent> = Vec::with_capacity(raw_events.len());
    let mut max_ms = 0u64;
    let mut total_notes = 0usize;
    for re in raw_events {
        let ms = tick_to_ms(re.tick);
        if ms > max_ms {
            max_ms = ms;
        }
        if (re.status & 0xF0) == 0x90 && re.data2 > 0 {
            total_notes += 1;
        }
        events.push(ParsedEvent {
            time_ms: ms,
            tick: re.tick,
            track: re.track,
            status: re.status,
            data1: re.data1,
            data2: re.data2,
        });
    }

    let first_us = clean_tempos.first().map(|t| t.us_per_quarter).unwrap_or(500_000);
    let bpm = (60_000_000u32 / first_us.max(1)).clamp(30, 300);

    Ok(ParsedMidi {
        ticks_per_quarter: tpq,
        bpm,
        duration_ms: max_ms.max(1000),
        note_count: total_notes,
        tracks: tracks_meta,
        events,
        tempos: clean_tempos,
    })
}

/// 将处理后的音符/音轨/变速/移调结果重新编码为 Rust 兼容的标准 SMF Type 0 MIDI 文件
fn encode_cleaned_smf(
    parsed: &ParsedMidi,
    enabled_tracks: &BTreeSet<usize>,
    speed: f32,
    transpose: i8,
    clamp_rust_range: bool,
) -> Vec<u8> {
    let sp = speed.clamp(0.5, 2.0) as f64;
    let tpq = parsed.ticks_per_quarter.max(96);

    #[derive(Clone)]
    struct OutEvt {
        tick: u64,
        bytes: Vec<u8>,
    }

    let mut out_evts: Vec<OutEvt> = Vec::new();
    for tp in &parsed.tempos {
        let adj_us = ((tp.us_per_quarter as f64) / sp).round().clamp(100_000.0, 2_000_000.0) as u32;
        out_evts.push(OutEvt {
            tick: tp.tick,
            bytes: vec![
                0xFF,
                0x51,
                0x03,
                ((adj_us >> 16) & 0xFF) as u8,
                ((adj_us >> 8) & 0xFF) as u8,
                (adj_us & 0xFF) as u8,
            ],
        });
    }

    for ev in &parsed.events {
        if !enabled_tracks.is_empty() && !enabled_tracks.contains(&ev.track) {
            continue;
        }
        let kind = ev.status & 0xF0;
        let ch = ev.status & 0x0F;
        match kind {
            0x80 | 0x90 => {
                let mut note = ev.data1 as i16;
                if ch != 9 {
                    note += transpose as i16;
                    if clamp_rust_range {
                        while note < 36 {
                            note += 12;
                        }
                        while note > 96 {
                            note -= 12;
                        }
                    }
                    note = note.clamp(0, 127);
                }
                out_evts.push(OutEvt {
                    tick: ev.tick,
                    bytes: vec![ev.status, note as u8, ev.data2],
                });
            }
            0xC0 => {
                out_evts.push(OutEvt {
                    tick: ev.tick,
                    bytes: vec![ev.status, ev.data1],
                });
            }
            _ => {}
        }
    }

    out_evts.sort_by_key(|e| e.tick);
    let mut track_bytes = Vec::new();
    let mut last_tick = 0u64;
    for ev in out_evts {
        let delta = ev.tick.saturating_sub(last_tick).min(u32::MAX as u64) as u32;
        last_tick = ev.tick;
        write_vlq(&mut track_bytes, delta);
        track_bytes.extend_from_slice(&ev.bytes);
    }
    // End of Track
    track_bytes.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);

    let mut file = Vec::with_capacity(14 + 8 + track_bytes.len());
    file.extend_from_slice(b"MThd");
    file.extend_from_slice(&6u32.to_be_bytes());
    file.extend_from_slice(&0u16.to_be_bytes()); // Type 0 单轨（Rust 兼容性最佳）
    file.extend_from_slice(&1u16.to_be_bytes());
    file.extend_from_slice(&tpq.to_be_bytes());
    file.extend_from_slice(b"MTrk");
    file.extend_from_slice(&(track_bytes.len() as u32).to_be_bytes());
    file.extend_from_slice(&track_bytes);
    file
}

/* ===================== 内置 6 首经典示例多轨 MIDI 生成器 ===================== */

struct BuiltinNote {
    start_beat: f32,
    dur_beat: f32,
    note: u8,
    vel: u8,
}

struct BuiltinTrackDef<'a> {
    name: &'a str,
    channel: u8,
    program: u8,
    notes: Vec<BuiltinNote>,
}

fn build_smf_type1(bpm: u32, tracks: &[BuiltinTrackDef<'_>]) -> Vec<u8> {
    let tpq: u16 = 480;
    let us_pq = 60_000_000u32 / bpm.max(40);
    let mut out = Vec::new();
    out.extend_from_slice(b"MThd");
    out.extend_from_slice(&6u32.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out.extend_from_slice(&(tracks.len() as u16).to_be_bytes());
    out.extend_from_slice(&tpq.to_be_bytes());

    for (idx, trk) in tracks.iter().enumerate() {
        let mut evts: Vec<(u64, Vec<u8>)> = Vec::new();
        // Track Name
        let mut name_meta = vec![0xFF, 0x03];
        let nb = trk.name.as_bytes();
        write_vlq(&mut name_meta, nb.len() as u32);
        name_meta.extend_from_slice(nb);
        evts.push((0, name_meta));

        if idx == 0 {
            evts.push((
                0,
                vec![
                    0xFF,
                    0x51,
                    0x03,
                    ((us_pq >> 16) & 0xFF) as u8,
                    ((us_pq >> 8) & 0xFF) as u8,
                    (us_pq & 0xFF) as u8,
                ],
            ));
        }
        if trk.channel != 9 {
            evts.push((0, vec![0xC0 | (trk.channel & 0x0F), trk.program & 0x7F]));
        }
        for n in &trk.notes {
            let st = (n.start_beat * (tpq as f32)).round() as u64;
            let ed = ((n.start_beat + n.dur_beat.max(0.1)) * (tpq as f32)).round() as u64;
            evts.push((st, vec![0x90 | (trk.channel & 0x0F), n.note, n.vel]));
            evts.push((ed, vec![0x80 | (trk.channel & 0x0F), n.note, 0]));
        }
        evts.sort_by_key(|e| e.0);

        let mut buf = Vec::new();
        let mut last = 0u64;
        for (tk, b) in evts {
            let d = tk.saturating_sub(last) as u32;
            last = tk;
            write_vlq(&mut buf, d);
            buf.extend_from_slice(&b);
        }
        buf.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);
        out.extend_from_slice(b"MTrk");
        out.extend_from_slice(&(buf.len() as u32).to_be_bytes());
        out.extend_from_slice(&buf);
    }
    out
}

fn seq_notes(items: &[(u8, f32)], vel: u8) -> Vec<BuiltinNote> {
    let mut cur = 0.0f32;
    let mut out = Vec::new();
    for &(n, dur) in items {
        if n > 0 {
            out.push(BuiltinNote {
                start_beat: cur,
                dur_beat: (dur * 0.92).max(0.1),
                note: n,
                vel,
            });
        }
        cur += dur;
    }
    out
}

fn ensure_builtin_songs(dir: &Path) {
    let _ = fs::create_dir_all(dir);

    // 1. Canon in D (卡农)
    let p1 = dir.join("01_canon_in_d.mid");
    if !p1.exists() {
        let mel = seq_notes(
            &[
                (78, 1.0), (76, 1.0), (74, 1.0), (73, 1.0), (71, 1.0), (69, 1.0), (71, 1.0), (73, 1.0),
                (74, 0.5), (78, 0.5), (81, 0.5), (79, 0.5), (78, 0.5), (74, 0.5), (78, 0.5), (76, 0.5),
                (74, 0.5), (71, 0.5), (74, 0.5), (73, 0.5), (71, 0.5), (67, 0.5), (69, 0.5), (73, 0.5),
                (74, 0.5), (73, 0.5), (74, 0.5), (62, 0.5), (61, 0.5), (69, 0.5), (64, 0.5), (66, 0.5),
                (62, 0.5), (74, 0.5), (73, 0.5), (71, 0.5), (73, 0.5), (78, 0.5), (81, 0.5), (83, 0.5),
                (79, 0.5), (78, 0.5), (76, 0.5), (79, 0.5), (78, 0.5), (76, 0.5), (74, 0.5), (73, 0.5),
                (71, 0.5), (69, 0.5), (67, 0.5), (66, 0.5), (64, 0.5), (67, 0.5), (66, 0.5), (64, 0.5),
                (62, 2.0),
            ],
            96,
        );
        let mut bass = Vec::new();
        let prog = [50u8, 45, 47, 42, 43, 38, 43, 45];
        for rep in 0..3 {
            for (i, &root) in prog.iter().enumerate() {
                let st = (rep * 8 + i) as f32 * 1.0;
                bass.push(BuiltinNote { start_beat: st, dur_beat: 0.48, note: root, vel: 76 });
                bass.push(BuiltinNote { start_beat: st + 0.5, dur_beat: 0.48, note: root + 7, vel: 68 });
            }
        }
        let bytes = build_smf_type1(
            82,
            &[
                BuiltinTrackDef { name: "Melody Piano", channel: 0, program: 0, notes: mel },
                BuiltinTrackDef { name: "Bass Accomp", channel: 1, program: 0, notes: bass },
            ],
        );
        let _ = fs::write(&p1, bytes);
    }

    // 2. Fur Elise (致爱丽丝)
    let p2 = dir.join("02_fur_elise.mid");
    if !p2.exists() {
        let mel = seq_notes(
            &[
                (76, 0.5), (75, 0.5), (76, 0.5), (75, 0.5), (76, 0.5), (71, 0.5), (74, 0.5), (72, 0.5), (69, 1.5),
                (60, 0.5), (64, 0.5), (69, 0.5), (71, 1.5), (64, 0.5), (68, 0.5), (71, 0.5), (72, 1.5),
                (64, 0.5), (76, 0.5), (75, 0.5), (76, 0.5), (75, 0.5), (76, 0.5), (71, 0.5), (74, 0.5), (72, 0.5), (69, 1.5),
                (60, 0.5), (64, 0.5), (69, 0.5), (71, 1.5), (64, 0.5), (72, 0.5), (71, 0.5), (69, 2.0),
                (71, 0.5), (72, 0.5), (74, 0.5), (76, 1.5), (67, 0.5), (77, 0.5), (76, 0.5), (74, 1.5),
                (65, 0.5), (76, 0.5), (74, 0.5), (72, 1.5), (64, 0.5), (74, 0.5), (72, 0.5), (71, 1.5),
            ],
            92,
        );
        let bass = seq_notes(
            &[
                (0, 4.0), (45, 0.5), (52, 0.5), (57, 1.0), (0, 1.0), (40, 0.5), (52, 0.5), (56, 1.0), (0, 1.0),
                (45, 0.5), (52, 0.5), (57, 1.0), (0, 4.0), (45, 0.5), (52, 0.5), (57, 1.0), (0, 1.0),
                (40, 0.5), (52, 0.5), (56, 1.0), (0, 1.0), (45, 0.5), (52, 0.5), (57, 1.5),
            ],
            72,
        );
        let bytes = build_smf_type1(
            116,
            &[
                BuiltinTrackDef { name: "Right Hand", channel: 0, program: 0, notes: mel },
                BuiltinTrackDef { name: "Left Hand", channel: 1, program: 0, notes: bass },
            ],
        );
        let _ = fs::write(&p2, bytes);
    }

    // 3. Korobeiniki (俄罗斯方块主题曲)
    let p3 = dir.join("03_tetris_theme.mid");
    if !p3.exists() {
        let mel = seq_notes(
            &[
                (76, 1.0), (71, 0.5), (72, 0.5), (74, 1.0), (72, 0.5), (71, 0.5),
                (69, 1.0), (69, 0.5), (72, 0.5), (76, 1.0), (74, 0.5), (72, 0.5),
                (71, 1.5), (72, 0.5), (74, 1.0), (76, 1.0), (72, 1.0), (69, 1.0), (69, 1.5), (0, 0.5),
                (74, 1.5), (77, 0.5), (81, 1.0), (79, 0.5), (77, 0.5),
                (76, 1.5), (72, 0.5), (76, 1.0), (74, 0.5), (72, 0.5),
                (71, 1.0), (71, 0.5), (72, 0.5), (74, 1.0), (76, 1.0), (72, 1.0), (69, 1.0), (69, 2.0),
            ],
            100,
        );
        let bass = seq_notes(
            &[
                (52, 0.5), (64, 0.5), (52, 0.5), (64, 0.5), (52, 0.5), (64, 0.5), (52, 0.5), (64, 0.5),
                (45, 0.5), (57, 0.5), (45, 0.5), (57, 0.5), (45, 0.5), (57, 0.5), (45, 0.5), (57, 0.5),
                (56, 0.5), (64, 0.5), (56, 0.5), (64, 0.5), (45, 0.5), (57, 0.5), (45, 0.5), (57, 0.5),
                (50, 0.5), (62, 0.5), (50, 0.5), (62, 0.5), (48, 0.5), (60, 0.5), (48, 0.5), (60, 0.5),
                (52, 0.5), (64, 0.5), (52, 0.5), (64, 0.5), (45, 0.5), (57, 0.5), (45, 0.5), (57, 0.5),
            ],
            78,
        );
        let bytes = build_smf_type1(
            142,
            &[
                BuiltinTrackDef { name: "Lead", channel: 0, program: 80, notes: mel },
                BuiltinTrackDef { name: "Bass", channel: 1, program: 33, notes: bass },
            ],
        );
        let _ = fs::write(&p3, bytes);
    }

    // 4. Ode to Joy (欢乐颂)
    let p4 = dir.join("04_ode_to_joy.mid");
    if !p4.exists() {
        let mel = seq_notes(
            &[
                (64, 1.0), (64, 1.0), (65, 1.0), (67, 1.0), (67, 1.0), (65, 1.0), (64, 1.0), (62, 1.0),
                (60, 1.0), (60, 1.0), (62, 1.0), (64, 1.0), (64, 1.5), (62, 0.5), (62, 2.0),
                (64, 1.0), (64, 1.0), (65, 1.0), (67, 1.0), (67, 1.0), (65, 1.0), (64, 1.0), (62, 1.0),
                (60, 1.0), (60, 1.0), (62, 1.0), (64, 1.0), (62, 1.5), (60, 0.5), (60, 2.0),
            ],
            96,
        );
        let bytes = build_smf_type1(
            122,
            &[BuiltinTrackDef { name: "Main Trumpet", channel: 0, program: 56, notes: mel }],
        );
        let _ = fs::write(&p4, bytes);
    }

    // 5. Greensleeves (绿袖子 - 适合木吉他/排箫)
    let p5 = dir.join("05_greensleeves.mid");
    if !p5.exists() {
        let mel = seq_notes(
            &[
                (69, 1.0), (72, 2.0), (74, 1.0), (76, 1.5), (77, 0.5), (76, 1.0), (74, 2.0), (71, 1.0),
                (67, 1.5), (69, 0.5), (71, 1.0), (72, 2.0), (69, 1.0), (69, 1.5), (68, 0.5), (69, 1.0),
                (71, 2.0), (68, 1.0), (64, 2.0), (69, 1.0), (72, 2.0), (74, 1.0), (76, 1.5), (77, 0.5),
                (76, 1.0), (74, 2.0), (71, 1.0), (67, 1.5), (69, 0.5), (71, 1.0), (72, 1.5), (71, 0.5),
                (69, 1.0), (68, 1.5), (66, 0.5), (68, 1.0), (69, 3.0),
            ],
            90,
        );
        let bytes = build_smf_type1(
            108,
            &[BuiltinTrackDef { name: "Acoustic Guitar", channel: 0, program: 24, notes: mel }],
        );
        let _ = fs::write(&p5, bytes);
    }

    // 6. Campfire Rock Groove (架子鼓 + 贝斯合奏)
    let p6 = dir.join("06_campfire_drums.mid");
    if !p6.exists() {
        let mut drums = Vec::new();
        let mut bass = Vec::new();
        let bass_line = [40u8, 40, 43, 45, 40, 40, 47, 45];
        for bar in 0..8 {
            let base = (bar * 4) as f32;
            for step in 0..8 {
                let t = base + (step as f32) * 0.5;
                // Hi-hat (42) every 8th note
                drums.push(BuiltinNote { start_beat: t, dur_beat: 0.25, note: 42, vel: 78 });
                // Kick (36) on 0, 3, 4
                if step == 0 || step == 3 || step == 4 {
                    drums.push(BuiltinNote { start_beat: t, dur_beat: 0.35, note: 36, vel: 105 });
                }
                // Snare (38) on 2, 6
                if step == 2 || step == 6 {
                    drums.push(BuiltinNote { start_beat: t, dur_beat: 0.35, note: 38, vel: 102 });
                }
                // Crash (49) on bar 0 & 4
                if step == 0 && (bar == 0 || bar == 4) {
                    drums.push(BuiltinNote { start_beat: t, dur_beat: 0.5, note: 49, vel: 96 });
                }
                let bn = bass_line[step];
                bass.push(BuiltinNote { start_beat: t, dur_beat: 0.42, note: bn, vel: 88 });
            }
        }
        let bytes = build_smf_type1(
            114,
            &[
                BuiltinTrackDef { name: "Junkyard Drum Kit", channel: 9, program: 0, notes: drums },
                BuiltinTrackDef { name: "Rock Bass", channel: 1, program: 34, notes: bass },
            ],
        );
        let _ = fs::write(&p6, bytes);
    }
}

/* ===================== 自动探测 Rust instruments 目录 ===================== */

#[cfg(windows)]
fn detect_rust_instruments_dir() -> Option<PathBuf> {
    let mut steam_roots: Vec<PathBuf> = Vec::new();
    if let Ok(hkcu) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .open_subkey(r"Software\Valve\Steam")
    {
        if let Ok(path) = hkcu.get_value::<String, _>("SteamPath") {
            let clean = path.trim();
            if !clean.is_empty() {
                steam_roots.push(PathBuf::from(clean));
            }
        }
    }
    steam_roots.push(PathBuf::from(r"C:\Program Files (x86)\Steam"));
    steam_roots.push(PathBuf::from(r"D:\Steam"));
    steam_roots.push(PathBuf::from(r"E:\Steam"));

    let mut libraries: Vec<PathBuf> = Vec::new();
    for root in &steam_roots {
        libraries.push(root.clone());
        let vdf = root.join("steamapps").join("libraryfolders.vdf");
        if let Ok(content) = fs::read_to_string(&vdf) {
            for line in content.lines() {
                let l = line.trim();
                if l.starts_with("\"path\"") {
                    let parts: Vec<&str> = l.split('"').collect();
                    if parts.len() >= 4 {
                        let p = parts[3].replace("\\\\", "\\");
                        if !p.is_empty() {
                            libraries.push(PathBuf::from(p));
                        }
                    }
                }
            }
        }
    }

    for lib in libraries {
        let rust_dir = lib.join("steamapps").join("common").join("Rust");
        if rust_dir.exists() {
            return Some(rust_dir.join("instruments"));
        }
    }
    None
}

#[cfg(not(windows))]
fn detect_rust_instruments_dir() -> Option<PathBuf> {
    None
}

fn sanitize_ascii_filename(raw: &str) -> String {
    let stem = Path::new(raw)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(raw);
    let mut out = String::new();
    for ch in stem.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch.to_ascii_lowercase());
        } else if ch.is_whitespace() {
            if !out.ends_with('_') {
                out.push('_');
            }
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        format!("song_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() % 100000)
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn pretty_title_from_filename(filename: &str) -> String {
    match filename.to_ascii_lowercase().as_str() {
        "01_canon_in_d.mid" => "卡农 · Canon in D".to_string(),
        "02_fur_elise.mid" => "致爱丽丝 · Für Elise".to_string(),
        "03_tetris_theme.mid" => "俄罗斯方块 · Korobeiniki".to_string(),
        "04_ode_to_joy.mid" => "欢乐颂 · Ode to Joy".to_string(),
        "05_greensleeves.mid" => "绿袖子 · Greensleeves".to_string(),
        "06_campfire_drums.mid" => "营火摇滚鼓点 · Campfire Drums".to_string(),
        _ => Path::new(filename)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(filename)
            .replace('_', " "),
    }
}

/* ===================== MidiPlayerManager 主控制器 ===================== */

struct LiveRuntime {
    playing: bool,
    paused: bool,
    song_id: Option<String>,
    song_title: Option<String>,
    position_ms: u64,
    duration_ms: u64,
    device_id: Option<u32>,
    device_name: Option<String>,
    speed: f32,
    transpose: i8,
    loop_mode: String,
    clamp_rust_range: bool,
    enabled_tracks: Vec<usize>,
    error: Option<String>,
}

struct CachedSong {
    info: MidiSongInfo,
    path: PathBuf,
    parsed: Arc<ParsedMidi>,
}

#[derive(Clone)]
pub struct MidiPlayerManager {
    data_dir: PathBuf,
    builtin_dir: PathBuf,
    custom_dir: PathBuf,
    config_file: PathBuf,
    config: Arc<Mutex<MidiConfigFile>>,
    songs: Arc<Mutex<Vec<CachedSong>>>,
    runtime: Arc<Mutex<LiveRuntime>>,
    play_gen: Arc<AtomicU64>,
    stop_flag: Arc<AtomicBool>,
    pause_flag: Arc<AtomicBool>,
}

impl MidiPlayerManager {
    pub fn new() -> Self {
        let data_dir = resolve_default_data_dir();
        let lib_root = data_dir.join("midi-library");
        let builtin_dir = lib_root.join("builtin");
        let custom_dir = lib_root.join("custom");
        let config_file = data_dir.join("midi-config.json");
        let _ = fs::create_dir_all(&custom_dir);
        ensure_builtin_songs(&builtin_dir);

        let cfg = fs::read_to_string(&config_file)
            .ok()
            .and_then(|raw| serde_json::from_str::<MidiConfigFile>(&raw).ok())
            .unwrap_or_default();

        let mgr = Self {
            data_dir,
            builtin_dir,
            custom_dir,
            config_file,
            config: Arc::new(Mutex::new(cfg.clone())),
            songs: Arc::new(Mutex::new(Vec::new())),
            runtime: Arc::new(Mutex::new(LiveRuntime {
                playing: false,
                paused: false,
                song_id: None,
                song_title: None,
                position_ms: 0,
                duration_ms: 0,
                device_id: None,
                device_name: None,
                speed: cfg.speed.clamp(0.5, 2.0),
                transpose: cfg.transpose.clamp(-24, 24),
                loop_mode: cfg.loop_mode,
                clamp_rust_range: cfg.clamp_rust_range,
                enabled_tracks: Vec::new(),
                error: None,
            })),
            play_gen: Arc::new(AtomicU64::new(0)),
            stop_flag: Arc::new(AtomicBool::new(false)),
            pause_flag: Arc::new(AtomicBool::new(false)),
        };
        mgr.select_initial_device();
        mgr.reload_library();
        mgr
    }

    fn persist_config(&self, cfg: &MidiConfigFile) {
        let _ = fs::create_dir_all(&self.data_dir);
        if let Ok(json) = serde_json::to_string_pretty(cfg) {
            let _ = fs::write(&self.config_file, json);
        }
    }

    pub fn list_devices(&self) -> Vec<MidiDeviceItem> {
        winmm::list_devices()
            .into_iter()
            .map(|(id, name)| {
                let lower = name.to_ascii_lowercase();
                let is_synth = lower.contains("microsoft gs") || lower.contains("wavetable");
                let is_virtual = !is_synth
                    && (lower.contains("loopmidi")
                        || lower.contains("virtual")
                        || lower.contains("rust")
                        || lower.contains("iac")
                        || lower.contains("loopbe")
                        || lower.contains("tevirtual"));
                MidiDeviceItem {
                    id,
                    name,
                    is_virtual,
                    is_synth,
                }
            })
            .collect()
    }

    fn select_initial_device(&self) {
        let devs = self.list_devices();
        let pref = self.config.lock_unpoison().preferred_device_name.clone();
        let chosen = pref
            .as_deref()
            .and_then(|p| devs.iter().find(|d| d.name == p))
            .or_else(|| devs.iter().find(|d| d.is_virtual))
            .or_else(|| devs.first());
        if let Some(dev) = chosen {
            let mut rt = self.runtime.lock_unpoison();
            rt.device_id = Some(dev.id);
            rt.device_name = Some(dev.name.clone());
        }
    }

    fn effective_rust_dir(&self) -> Option<PathBuf> {
        let custom = self.config.lock_unpoison().custom_rust_dir.trim().to_string();
        if !custom.is_empty() {
            return Some(PathBuf::from(custom));
        }
        detect_rust_instruments_dir()
    }

    pub fn reload_library(&self) {
        let rust_dir = self.effective_rust_dir();
        let mut exported_set: HashMap<String, String> = HashMap::new();
        if let Some(ref rd) = rust_dir {
            if let Ok(rd_entries) = fs::read_dir(rd) {
                for ent in rd_entries.flatten() {
                    let p = ent.path();
                    if p.extension()
                        .and_then(|s| s.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("mid") || e.eq_ignore_ascii_case("midi"))
                    {
                        if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                            exported_set.insert(stem.to_ascii_lowercase(), stem.to_string());
                        }
                    }
                }
            }
        }

        let mut loaded: Vec<CachedSong> = Vec::new();
        let mut scan_dir = |dir: &Path, source: &str| {
            let Ok(entries) = fs::read_dir(dir) else {
                return;
            };
            let mut files: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.is_file()
                        && p.extension()
                            .and_then(|s| s.to_str())
                            .is_some_and(|e| e.eq_ignore_ascii_case("mid") || e.eq_ignore_ascii_case("midi"))
                })
                .collect();
            files.sort();
            for p in files {
                let Some(fname) = p.file_name().and_then(|s| s.to_str()) else {
                    continue;
                };
                let Ok(bytes) = fs::read(&p) else {
                    continue;
                };
                let Ok(parsed) = parse_smf(&bytes) else {
                    continue;
                };
                let id = format!("{source}:{fname}");
                let safe_stem = sanitize_ascii_filename(fname);
                let exported_name = if source == "rust" {
                    p.file_stem().and_then(|s| s.to_str()).map(|s| s.to_string())
                } else {
                    exported_set.get(&safe_stem.to_ascii_lowercase()).cloned()
                };
                let info = MidiSongInfo {
                    id,
                    title: pretty_title_from_filename(fname),
                    filename: fname.to_string(),
                    source: source.to_string(),
                    duration_ms: parsed.duration_ms,
                    bpm: parsed.bpm,
                    note_count: parsed.note_count,
                    tracks: parsed.tracks.clone(),
                    exported_name,
                };
                loaded.push(CachedSong {
                    info,
                    path: p,
                    parsed: Arc::new(parsed),
                });
            }
        };

        scan_dir(&self.custom_dir, "custom");
        scan_dir(&self.builtin_dir, "builtin");
        if let Some(ref rd) = rust_dir {
            scan_dir(rd, "rust");
        }

        *self.songs.lock_unpoison() = loaded;
    }

    pub fn get_overview(&self, refresh_scan: bool) -> MidiOverviewResponse {
        if refresh_scan {
            self.reload_library();
        }
        let devices = self.list_devices();
        let has_virtual_port = devices.iter().any(|d| d.is_virtual);
        {
            let mut rt = self.runtime.lock_unpoison();
            // 若当前选中设备失效或刚安装 loopMIDI，自动同步有效设备
            let cur_valid = rt
                .device_id
                .is_some_and(|id| devices.iter().any(|d| d.id == id));
            if !cur_valid {
                if let Some(best) = devices.iter().find(|d| d.is_virtual).or_else(|| devices.first()) {
                    rt.device_id = Some(best.id);
                    rt.device_name = Some(best.name.clone());
                } else {
                    rt.device_id = None;
                    rt.device_name = None;
                }
            }
        }

        let songs: Vec<MidiSongInfo> = self.songs.lock_unpoison().iter().map(|s| s.info.clone()).collect();
        let rust_dir = self.effective_rust_dir().map(|p| p.to_string_lossy().to_string());
        let custom_rust_dir = self.config.lock_unpoison().custom_rust_dir.clone();
        let playback = self.get_playback_status();

        MidiOverviewResponse {
            ok: true,
            devices,
            has_virtual_port,
            loopmidi_installed: find_installed_loopmidi().is_some(),
            loopmidi_bundled: cfg!(windows),
            rust_instruments_dir: rust_dir,
            custom_rust_dir,
            songs,
            playback,
        }
    }

    /// 内置虚拟 MIDI（loopMIDI）一键安装或直接拉起
    pub fn setup_or_launch_loopmidi(&self) -> Result<(&'static str, String), String> {
        #[cfg(not(windows))]
        {
            return Err("仅支持 Windows 平台安装或启动 loopMIDI".to_string());
        }

        #[cfg(windows)]
        {
            if let Some(exe) = find_installed_loopmidi() {
                std::process::Command::new(&exe)
                    .spawn()
                    .map_err(|e| format!("启动 loopMIDI 失败：{e}"))?;
                return Ok((
                    "launched",
                    "已启动 loopMIDI（若尚未创建端口，请在 loopMIDI 窗口左下角点 + 新建端口，再点「刷新端口」）".to_string(),
                ));
            }

            let tools_dir = self.data_dir.join("tools");
            fs::create_dir_all(&tools_dir).map_err(|e| format!("无法创建工具目录：{e}"))?;
            let installer_path = tools_dir.join("loopMIDISetup.exe");
            let need_write = fs::metadata(&installer_path)
                .map(|m| m.len() != BUNDLED_LOOPMIDI_SETUP.len() as u64)
                .unwrap_or(true);
            if need_write {
                fs::write(&installer_path, BUNDLED_LOOPMIDI_SETUP)
                    .map_err(|e| format!("释放内置 loopMIDI 安装包失败：{e}"))?;
            }

            // 通过 cmd /C start 拉起带 UAC 清单的驱动安装器，避免 Command::new 报 740 提权错误且无黑框闪烁
            let path_str = installer_path.to_string_lossy().to_string();
            std::process::Command::new("cmd.exe")
                .args(["/C", "start", "", &path_str])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("调起内置安装器失败：{e}"))?;

            Ok((
                "installer_started",
                "已调起内置 loopMIDI 驱动安装向导，请点击「是」并完成安装（约 10 秒），装完点「刷新端口」即可直连 Rust".to_string(),
            ))
        }
    }

    pub fn get_playback_status(&self) -> MidiPlaybackStatus {
        let rt = self.runtime.lock_unpoison();
        MidiPlaybackStatus {
            playing: rt.playing,
            paused: rt.paused,
            song_id: rt.song_id.clone(),
            song_title: rt.song_title.clone(),
            position_ms: rt.position_ms,
            duration_ms: rt.duration_ms,
            device_id: rt.device_id,
            device_name: rt.device_name.clone(),
            speed: rt.speed,
            transpose: rt.transpose,
            loop_mode: rt.loop_mode.clone(),
            clamp_rust_range: rt.clamp_rust_range,
            enabled_tracks: rt.enabled_tracks.clone(),
            error: rt.error.clone(),
        }
    }

    pub fn import_midi_base64(&self, filename: &str, data_b64: &str) -> Result<MidiSongInfo, String> {
        let bytes = STANDARD
            .decode(data_b64.trim())
            .map_err(|_| "MIDI 文件 Base64 解码失败".to_string())?;
        if bytes.len() > 2 * 1024 * 1024 {
            return Err("MIDI 文件过大（超过 2 MB）".to_string());
        }
        // 校验是否为合法 MIDI 文件
        let _parsed = parse_smf(&bytes)?;
        let stem = Path::new(filename)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("imported")
            .chars()
            .filter(|c| !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
            .collect::<String>()
            .trim()
            .to_string();
        let safe_name = if stem.is_empty() {
            format!("imported_{}.mid", sanitize_ascii_filename(filename))
        } else {
            format!("{stem}.mid")
        };
        let _ = fs::create_dir_all(&self.custom_dir);
        let dest = self.custom_dir.join(&safe_name);
        fs::write(&dest, &bytes).map_err(|e| format!("保存 MIDI 文件失败：{e}"))?;
        self.reload_library();
        let target_id = format!("custom:{safe_name}");
        self.songs
            .lock_unpoison()
            .iter()
            .find(|s| s.info.id == target_id)
            .map(|s| s.info.clone())
            .ok_or_else(|| "导入完成但读取曲目失败".to_string())
    }

    pub fn delete_song(&self, song_id: &str) -> Result<(), String> {
        if !song_id.starts_with("custom:") && !song_id.starts_with("rust:") {
            return Err("内置示例曲目不可删除".to_string());
        }
        let target_path = self
            .songs
            .lock_unpoison()
            .iter()
            .find(|s| s.info.id == song_id)
            .map(|s| s.path.clone())
            .ok_or_else(|| "未找到指定曲目".to_string())?;
        if self.runtime.lock_unpoison().song_id.as_deref() == Some(song_id) {
            self.stop_sync();
        }
        fs::remove_file(&target_path).map_err(|e| format!("删除文件失败：{e}"))?;
        self.reload_library();
        Ok(())
    }

    pub fn update_settings(
        &self,
        device_id: Option<u32>,
        speed: Option<f32>,
        transpose: Option<i8>,
        loop_mode: Option<String>,
        clamp_rust_range: Option<bool>,
        enabled_tracks: Option<Vec<usize>>,
        custom_rust_dir: Option<String>,
    ) -> MidiOverviewResponse {
        let mut need_rescan = false;
        let devs = self.list_devices();
        {
            let mut cfg = self.config.lock_unpoison();
            let mut rt = self.runtime.lock_unpoison();
            if let Some(did) = device_id {
                if let Some(d) = devs.iter().find(|x| x.id == did) {
                    rt.device_id = Some(d.id);
                    rt.device_name = Some(d.name.clone());
                    cfg.preferred_device_name = Some(d.name.clone());
                }
            }
            if let Some(sp) = speed {
                let c = sp.clamp(0.5, 2.0);
                rt.speed = c;
                cfg.speed = c;
            }
            if let Some(tr) = transpose {
                let c = tr.clamp(-24, 24);
                rt.transpose = c;
                cfg.transpose = c;
            }
            if let Some(lm) = loop_mode {
                let clean = match lm.as_str() {
                    "single" => "single",
                    "playlist" => "playlist",
                    _ => "none",
                };
                rt.loop_mode = clean.to_string();
                cfg.loop_mode = clean.to_string();
            }
            if let Some(cl) = clamp_rust_range {
                rt.clamp_rust_range = cl;
                cfg.clamp_rust_range = cl;
            }
            if let Some(et) = enabled_tracks {
                rt.enabled_tracks = et;
            }
            if let Some(rd) = custom_rust_dir {
                let clean = rd.trim().to_string();
                if cfg.custom_rust_dir != clean {
                    cfg.custom_rust_dir = clean;
                    need_rescan = true;
                }
            }
            self.persist_config(&cfg);
        }
        self.get_overview(need_rescan)
    }

    /// 方案一：将清洗/分轨/移调/变速后的曲目一键导出到 <Rust>\instruments\<ascii_name>.mid
    pub fn export_to_rust_dir(
        &self,
        song_id: &str,
        enabled_tracks: Option<Vec<usize>>,
        custom_name: Option<String>,
    ) -> Result<(String, String), String> {
        let rust_dir = self
            .effective_rust_dir()
            .ok_or_else(|| "未自动检测到 Rust 安装目录，请在下方手动填写 <Rust>\\instruments 路径".to_string())?;
        fs::create_dir_all(&rust_dir).map_err(|e| format!("无法创建 Rust instruments 目录：{e}"))?;

        let song = self
            .songs
            .lock_unpoison()
            .iter()
            .find(|s| s.info.id == song_id)
            .map(|s| (s.info.clone(), s.parsed.clone()))
            .ok_or_else(|| "未找到该曲目".to_string())?;

        let (speed, transpose, clamp_range, default_tracks) = {
            let rt = self.runtime.lock_unpoison();
            (rt.speed, rt.transpose, rt.clamp_rust_range, rt.enabled_tracks.clone())
        };
        let tracks_vec = enabled_tracks.unwrap_or(default_tracks);
        let track_set: BTreeSet<usize> = tracks_vec.into_iter().collect();

        let export_stem = sanitize_ascii_filename(
            custom_name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&song.0.filename),
        );
        let out_path = rust_dir.join(format!("{export_stem}.mid"));
        let bytes = encode_cleaned_smf(&song.1, &track_set, speed, transpose, clamp_range);
        fs::write(&out_path, bytes).map_err(|e| format!("写入 Rust 乐器目录失败：{e}"))?;
        self.reload_library();
        Ok((export_stem, out_path.to_string_lossy().to_string()))
    }

    pub fn open_rust_instruments_dir(&self) -> Result<String, String> {
        let dir = self
            .effective_rust_dir()
            .ok_or_else(|| "未检测到 Rust 安装目录，请先手动填写目录路径".to_string())?;
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建目录：{e}"))?;
        let dir_str = dir.to_string_lossy().to_string();
        #[cfg(windows)]
        {
            std::process::Command::new("explorer.exe")
                .arg(&dir_str)
                .spawn()
                .map_err(|e| format!("打开目录失败：{e}"))?;
        }
        Ok(dir_str)
    }

    /// 方案二：在后台高精度播放线程实时推送 MIDI 信号至所选设备（loopMIDI / Windows 合成器）
    pub fn play_song(
        &self,
        song_id: &str,
        start_ms: Option<u64>,
        enabled_tracks: Option<Vec<usize>>,
        device_id_override: Option<u32>,
    ) -> Result<MidiPlaybackStatus, String> {
        let (song_info, parsed) = self
            .songs
            .lock_unpoison()
            .iter()
            .find(|s| s.info.id == song_id)
            .map(|s| (s.info.clone(), s.parsed.clone()))
            .ok_or_else(|| "未找到可播放的曲目".to_string())?;

        let devs = self.list_devices();
        let dev = {
            let rt = self.runtime.lock_unpoison();
            let target_id = device_id_override.or(rt.device_id);
            target_id
                .and_then(|id| devs.iter().find(|d| d.id == id))
                .or_else(|| devs.iter().find(|d| d.is_virtual))
                .or_else(|| devs.first())
                .cloned()
                .ok_or_else(|| "未检测到可用的 Windows MIDI 输出设备".to_string())?
        };

        let tracks_to_use = match enabled_tracks {
            Some(v) if !v.is_empty() => v,
            _ => song_info.tracks.iter().map(|t| t.index).collect(),
        };

        let seek_ms = start_ms.unwrap_or(0).min(parsed.duration_ms);
        let my_gen = self.play_gen.fetch_add(1, Ordering::SeqCst) + 1;
        self.stop_flag.store(false, Ordering::SeqCst);
        self.pause_flag.store(false, Ordering::SeqCst);

        {
            let mut rt = self.runtime.lock_unpoison();
            rt.playing = true;
            rt.paused = false;
            rt.song_id = Some(song_info.id.clone());
            rt.song_title = Some(song_info.title.clone());
            rt.position_ms = seek_ms;
            rt.duration_ms = parsed.duration_ms;
            rt.device_id = Some(dev.id);
            rt.device_name = Some(dev.name.clone());
            rt.enabled_tracks = tracks_to_use;
            rt.error = None;
        }

        let mgr = self.clone();
        let song_id_owned = song_info.id.clone();
        std::thread::spawn(move || {
            let midi_out = match winmm::NativeMidiOut::open(dev.id) {
                Ok(m) => m,
                Err(err) => {
                    let mut rt = mgr.runtime.lock_unpoison();
                    if mgr.play_gen.load(Ordering::SeqCst) == my_gen {
                        rt.playing = false;
                        rt.paused = false;
                        rt.error = Some(err);
                    }
                    return;
                }
            };

            let mut idx = parsed
                .events
                .partition_point(|e| e.time_ms < seek_ms);
            // 先补发起始点之前的音色 Program Change
            for pre in &parsed.events[..idx] {
                if (pre.status & 0xF0) == 0xC0 {
                    midi_out.send_short(pre.status, pre.data1, 0);
                }
            }

            let mut song_pos_ms = seek_ms as f64;
            let mut last_wall = Instant::now();
            let mut was_paused = false;
            let mut active_notes: HashMap<(u8, u8), u8> = HashMap::new(); // (ch, orig_note) -> sent_note

            loop {
                if mgr.play_gen.load(Ordering::SeqCst) != my_gen || mgr.stop_flag.load(Ordering::SeqCst) {
                    midi_out.all_notes_off();
                    return;
                }

                if mgr.pause_flag.load(Ordering::SeqCst) {
                    if !was_paused {
                        midi_out.all_notes_off();
                        active_notes.clear();
                        was_paused = true;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                    last_wall = Instant::now();
                    continue;
                }
                if was_paused {
                    was_paused = false;
                    last_wall = Instant::now();
                }

                let (speed, transpose, clamp_range, enabled_tracks) = {
                    let rt = mgr.runtime.lock_unpoison();
                    (
                        rt.speed.clamp(0.5, 2.0) as f64,
                        rt.transpose,
                        rt.clamp_rust_range,
                        rt.enabled_tracks.clone(),
                    )
                };

                let now = Instant::now();
                let dt_ms = now.duration_since(last_wall).as_secs_f64() * 1000.0;
                last_wall = now;
                song_pos_ms += dt_ms * speed;

                while idx < parsed.events.len() && (parsed.events[idx].time_ms as f64) <= song_pos_ms {
                    let ev = &parsed.events[idx];
                    idx += 1;

                    let track_ok = enabled_tracks.is_empty() || enabled_tracks.contains(&ev.track);
                    let kind = ev.status & 0xF0;
                    let ch = ev.status & 0x0F;

                    if kind == 0x90 && ev.data2 > 0 {
                        if !track_ok {
                            continue;
                        }
                        let mut note = ev.data1 as i16;
                        if ch != 9 {
                            note += transpose as i16;
                            if clamp_range {
                                while note < 36 {
                                    note += 12;
                                }
                                while note > 96 {
                                    note -= 12;
                                }
                            }
                            note = note.clamp(0, 127);
                        }
                        let sent = note as u8;
                        active_notes.insert((ch, ev.data1), sent);
                        midi_out.send_short(ev.status, sent, ev.data2);
                    } else if kind == 0x80 || (kind == 0x90 && ev.data2 == 0) {
                        if let Some(sent) = active_notes.remove(&(ch, ev.data1)) {
                            midi_out.send_short(0x80 | ch, sent, 0);
                        }
                    } else if kind == 0xC0 {
                        midi_out.send_short(ev.status, ev.data1, 0);
                    }
                }

                {
                    let mut rt = mgr.runtime.lock_unpoison();
                    if mgr.play_gen.load(Ordering::SeqCst) == my_gen {
                        rt.position_ms = (song_pos_ms as u64).min(parsed.duration_ms);
                    }
                }

                if idx >= parsed.events.len() || song_pos_ms >= (parsed.duration_ms as f64 + 120.0) {
                    midi_out.all_notes_off();
                    break;
                }

                // 精确休眠至下一音符（上限 12ms 以保证暂停/变速响应灵敏）
                let next_ms = parsed.events[idx].time_ms as f64;
                let wait_real_ms = ((next_ms - song_pos_ms) / speed).clamp(1.0, 12.0);
                std::thread::sleep(Duration::from_millis(wait_real_ms as u64));
            }

            // 播完后根据循环模式决定重播、下一首或停止
            if mgr.play_gen.load(Ordering::SeqCst) != my_gen {
                return;
            }
            let loop_mode = mgr.runtime.lock_unpoison().loop_mode.clone();
            if loop_mode == "single" {
                let et = mgr.runtime.lock_unpoison().enabled_tracks.clone();
                drop(midi_out);
                let _ = mgr.play_song(&song_id_owned, Some(0), Some(et), Some(dev.id));
            } else if loop_mode == "playlist" {
                let next_id = {
                    let list = mgr.songs.lock_unpoison();
                    if list.is_empty() {
                        None
                    } else {
                        let cur_i = list.iter().position(|s| s.info.id == song_id_owned).unwrap_or(0);
                        Some(list[(cur_i + 1) % list.len()].info.id.clone())
                    }
                };
                drop(midi_out);
                if let Some(nid) = next_id {
                    let _ = mgr.play_song(&nid, Some(0), None, Some(dev.id));
                }
            } else {
                let mut rt = mgr.runtime.lock_unpoison();
                if mgr.play_gen.load(Ordering::SeqCst) == my_gen {
                    rt.playing = false;
                    rt.paused = false;
                    rt.position_ms = 0;
                }
            }
        });

        Ok(self.get_playback_status())
    }

    pub fn toggle_pause(&self) -> MidiPlaybackStatus {
        let playing = self.runtime.lock_unpoison().playing;
        if !playing {
            return self.get_playback_status();
        }
        let next_paused = !self.pause_flag.load(Ordering::SeqCst);
        self.pause_flag.store(next_paused, Ordering::SeqCst);
        self.runtime.lock_unpoison().paused = next_paused;
        self.get_playback_status()
    }

    pub fn seek_ms(&self, pos_ms: u64) -> Result<MidiPlaybackStatus, String> {
        let (song_id, et, dev_id, was_paused) = {
            let rt = self.runtime.lock_unpoison();
            (rt.song_id.clone(), rt.enabled_tracks.clone(), rt.device_id, rt.paused)
        };
        let Some(sid) = song_id else {
            return Ok(self.get_playback_status());
        };
        let st = self.play_song(&sid, Some(pos_ms), Some(et), dev_id)?;
        if was_paused {
            return Ok(self.toggle_pause());
        }
        Ok(st)
    }

    pub fn stop_sync(&self) {
        self.play_gen.fetch_add(1, Ordering::SeqCst);
        self.stop_flag.store(true, Ordering::SeqCst);
        self.pause_flag.store(false, Ordering::SeqCst);
        let mut rt = self.runtime.lock_unpoison();
        rt.playing = false;
        rt.paused = false;
        rt.position_ms = 0;
    }
}
