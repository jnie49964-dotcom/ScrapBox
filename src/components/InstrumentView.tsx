import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  deleteMidiSong,
  exportMidiToRust,
  getMidiOverview,
  getMidiPlaybackStatus,
  importMidiFile,
  openRustInstrumentsDir,
  playMidiSong,
  seekMidiPlayback,
  setupLoopMidi,
  stopMidiPlayback,
  togglePauseMidi,
  updateMidiSettings,
} from '../api';
import type { MidiLoopMode, MidiOverviewResponse, MidiPlaybackStatus, MidiSongInfo } from '../types';
import { Icon } from './Icon';

type Notify = (msg: string, kind?: 'info' | 'success' | 'warn') => void;
type ZoneFilter = 'all' | 'hype' | 'piano' | 'guitar' | 'trumpet' | 'flute' | 'percussion' | 'rust';

interface InstrumentViewProps {
  active?: boolean;
  onNotify: Notify;
}

const LOOP_CYCLE: MidiLoopMode[] = ['none', 'single', 'playlist'];
const LOOP_LABEL: Record<MidiLoopMode, string> = {
  none: '顺序单曲',
  single: '单曲循环',
  playlist: '列表循环',
};
const BIND_KEYS = ['f6', 'f7', 'f8', 'p', 'o', 'u'] as const;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const HYPE_RE =
  /冲锋号|起床号|集合号|号角|逆战|着魔|处刑曲|加勒比|帝国进行曲|复仇者|黑人抬棺|astronomia|doom|thunderstruck|countdown|追梦赤子心|曹操|海贼王|巨人|残酷天使|numb|teen spirit|sweet child|unravel|青鸟|刀剑神域|俄罗斯方块|燃|鼓点/i;

/** 解析曲名末尾的 [钢琴·小号] 推荐乐器标签与纯净曲名 */
function parseSongMeta(song: MidiSongInfo): {
  cleanTitle: string;
  instruments: string[];
  isHype: boolean;
} {
  const raw = song.title.trim();
  const m = raw.match(/^(.*?)\s*[\[\【]([^\]\】]+)[\]\】]\s*$/);
  let cleanTitle = m ? m[1].trim() : raw;
  let instruments: string[] = [];
  if (m) {
    instruments = m[2]
      .split(/[·・/|、,\s]+/)
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && s !== '燃');
  } else if (song.source === 'builtin') {
    if (/drums/i.test(song.filename)) instruments = ['架子鼓'];
    else if (/greensleeves/i.test(song.filename)) instruments = ['吉他', '排箫'];
    else if (/ode_to_joy/i.test(song.filename)) instruments = ['小号', '钢琴'];
    else instruments = ['钢琴'];
  } else {
    // 若用户自行拖入未带括号的外部 MIDI，则依据音轨主乐器自动推断
    const set = new Set<string>();
    for (const tr of song.tracks) {
      if (tr.isPercussion) set.add('架子鼓');
      else if (tr.instrument.includes('吉他')) set.add('吉他');
      else if (tr.instrument.includes('小号') || tr.instrument.includes('铜管')) set.add('小号');
      else if (tr.instrument.includes('笛') || tr.instrument.includes('排箫')) set.add('排箫');
      else if (tr.instrument.includes('木琴')) set.add('木琴');
      else set.add('钢琴');
    }
    instruments = Array.from(set).slice(0, 2);
  }
  if (!cleanTitle) cleanTitle = raw;
  const isHype = HYPE_RE.test(raw) || HYPE_RE.test(song.filename);
  return { cleanTitle, instruments, isHype };
}

function instrumentTone(tag: string): string {
  if (tag.includes('小号') || tag.includes('大号') || tag.includes('号角')) return 'is-trumpet';
  if (tag.includes('吉他')) return 'is-guitar';
  if (tag.includes('排箫') || tag.includes('笛')) return 'is-flute';
  if (tag.includes('鼓') || tag.includes('木琴')) return 'is-perc';
  return 'is-piano';
}

function matchesZone(song: MidiSongInfo, zone: ZoneFilter): boolean {
  if (zone === 'all') return true;
  if (zone === 'rust') return song.source === 'rust' || Boolean(song.exportedName);
  const meta = parseSongMeta(song);
  if (zone === 'hype') return meta.isHype;
  const joined = meta.instruments.join(' ');
  if (zone === 'piano') return joined.includes('钢琴');
  if (zone === 'guitar') return joined.includes('吉他');
  if (zone === 'trumpet') return joined.includes('小号') || joined.includes('大号') || joined.includes('号角');
  if (zone === 'flute') return joined.includes('排箫') || joined.includes('笛');
  if (zone === 'percussion') return joined.includes('木琴') || joined.includes('鼓');
  return true;
}

function midiNoteName(n: number): string {
  const octave = Math.floor(n / 12) - 1;
  return `${NOTE_NAMES[n % 12]}${octave}`;
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '00:00';
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function InstrumentView({ active = true, onNotify }: InstrumentViewProps) {
  const [overview, setOverview] = useState<MidiOverviewResponse | null>(null);
  const [playback, setPlayback] = useState<MidiPlaybackStatus | null>(null);
  const [selectedSongId, setSelectedSongId] = useState<string | null>(null);
  const [selectedTracks, setSelectedTracks] = useState<number[]>([]);
  const [search, setSearch] = useState('');
  const [zone, setZone] = useState<ZoneFilter>('all');
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [setupBusy, setSetupBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [showSetupGuide, setShowSetupGuide] = useState(false);
  const [rustDirDraft, setRustDirDraft] = useState('');
  const [exportNameDraft, setExportNameDraft] = useState('');
  const [bindKey, setBindKey] = useState<string>('f6');
  const [lastExport, setLastExport] = useState<{ name: string; path: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const prevSongIdRef = useRef<string | null>(null);

  const loadOverview = useCallback(
    async (rescan = false, silent = true) => {
      try {
        const data = await getMidiOverview(rescan);
        setOverview(data);
        setPlayback(data.playback);
        setRustDirDraft(data.customRustDir || '');
        setSelectedSongId((cur) => {
          if (cur && data.songs.some((s) => s.id === cur)) return cur;
          if (data.playback.songId && data.songs.some((s) => s.id === data.playback.songId)) {
            return data.playback.songId;
          }
          return data.songs[0]?.id ?? null;
        });
        if (!silent) {
          onNotify(
            data.hasVirtualPort
              ? `已刷新端口与曲库（检测到虚拟 MIDI 端口，可直连 Rust 实时演奏）`
              : `已刷新曲库（共 ${data.songs.length} 首）`,
            'success'
          );
        }
      } catch (e) {
        if (!silent) onNotify(e instanceof Error ? e.message : '读取 MIDI 曲库失败', 'warn');
      }
    },
    [onNotify]
  );

  useEffect(() => {
    void loadOverview(false, true);
  }, [loadOverview]);

  // 播放中以 280ms 间隔高频同步进度条与自动切歌状态
  useEffect(() => {
    if (!active) return;
    const isPlaying = Boolean(playback?.playing);
    const intervalMs = isPlaying ? 280 : 2500;
    let disposed = false;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      getMidiPlaybackStatus()
        .then((st) => {
          if (disposed) return;
          setPlayback(st);
          if (st.songId && st.playing && st.songId !== prevSongIdRef.current) {
            prevSongIdRef.current = st.songId;
            setSelectedSongId(st.songId);
            if (st.enabledTracks.length > 0) setSelectedTracks(st.enabledTracks);
          }
        })
        .catch(() => {});
    }, intervalMs);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [active, playback?.playing]);

  const songs = overview?.songs ?? [];
  const devices = overview?.devices ?? [];
  const selectedSong: MidiSongInfo | null = useMemo(
    () => songs.find((s) => s.id === selectedSongId) ?? songs[0] ?? null,
    [songs, selectedSongId]
  );

  // 切换选中曲目时默认全选其有效音轨（若该曲目正在播放则同步后端已启用音轨）
  useEffect(() => {
    if (!selectedSong) {
      setSelectedTracks([]);
      return;
    }
    if (playback?.playing && playback.songId === selectedSong.id && playback.enabledTracks.length > 0) {
      setSelectedTracks(playback.enabledTracks);
    } else {
      setSelectedTracks(selectedSong.tracks.map((t) => t.index));
    }
    setExportNameDraft(selectedSong.exportedName || '');
  }, [selectedSong?.id]);

  const filteredSongs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return songs.filter((s) => {
      if (!matchesZone(s, zone)) return false;
      if (!q) return true;
      return s.title.toLowerCase().includes(q) || s.filename.toLowerCase().includes(q);
    });
  }, [songs, zone, search]);

  const zoneCounts = useMemo(() => {
    const counts: Record<ZoneFilter, number> = {
      all: songs.length,
      hype: 0,
      piano: 0,
      guitar: 0,
      trumpet: 0,
      flute: 0,
      percussion: 0,
      rust: 0,
    };
    for (const s of songs) {
      if (matchesZone(s, 'hype')) counts.hype += 1;
      if (matchesZone(s, 'piano')) counts.piano += 1;
      if (matchesZone(s, 'guitar')) counts.guitar += 1;
      if (matchesZone(s, 'trumpet')) counts.trumpet += 1;
      if (matchesZone(s, 'flute')) counts.flute += 1;
      if (matchesZone(s, 'percussion')) counts.percussion += 1;
      if (matchesZone(s, 'rust')) counts.rust += 1;
    }
    return counts;
  }, [songs]);

  const selectedMeta = useMemo(() => (selectedSong ? parseSongMeta(selectedSong) : null), [selectedSong]);

  const activeDevice = devices.find((d) => d.id === playback?.deviceId) ?? devices[0] ?? null;
  const isPlayingSelected = Boolean(playback?.playing && selectedSong && playback.songId === selectedSong.id);
  const progressPct =
    playback && playback.durationMs > 0
      ? Math.min(100, Math.max(0, (playback.positionMs / playback.durationMs) * 100))
      : 0;

  const handlePlaySong = async (song: MidiSongInfo, tracksOverride?: number[]) => {
    setSelectedSongId(song.id);
    const trks =
      tracksOverride ??
      (song.id === selectedSong?.id && selectedTracks.length > 0
        ? selectedTracks
        : song.tracks.map((t) => t.index));
    setSelectedTracks(trks);
    setBusy(true);
    try {
      const st = await playMidiSong({
        songId: song.id,
        startMs: 0,
        enabledTracks: trks,
        deviceId: playback?.deviceId ?? undefined,
      });
      prevSongIdRef.current = song.id;
      setPlayback(st);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '启动演奏失败', 'warn');
    } finally {
      setBusy(false);
    }
  };

  const handlePlayPauseMain = async () => {
    if (!selectedSong) return;
    if (isPlayingSelected) {
      try {
        const st = await togglePauseMidi();
        setPlayback(st);
      } catch (e) {
        onNotify(e instanceof Error ? e.message : '暂停/继续失败', 'warn');
      }
      return;
    }
    await handlePlaySong(selectedSong);
  };

  const handleStop = async () => {
    try {
      const st = await stopMidiPlayback();
      setPlayback(st);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '停止演奏失败', 'warn');
    }
  };

  const handleStepSong = (delta: number) => {
    const list = filteredSongs.length > 0 ? filteredSongs : songs;
    if (!list.length) return;
    const curIdx = list.findIndex((s) => s.id === selectedSong?.id);
    const nextIdx = (curIdx + delta + list.length) % list.length;
    const target = list[nextIdx];
    if (playback?.playing) {
      void handlePlaySong(target, target.tracks.map((t) => t.index));
    } else {
      setSelectedSongId(target.id);
    }
  };

  const handleScrub = async (e: MouseEvent) => {
    if (!selectedSong) return;
    const bar = e.currentTarget as HTMLDivElement;
    const rect = bar.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const targetMs = Math.round(ratio * (isPlayingSelected && playback ? playback.durationMs : selectedSong.durationMs));
    try {
      if (isPlayingSelected) {
        const st = await seekMidiPlayback(targetMs);
        setPlayback(st);
      } else {
        const st = await playMidiSong({
          songId: selectedSong.id,
          startMs: targetMs,
          enabledTracks: selectedTracks.length ? selectedTracks : selectedSong.tracks.map((t) => t.index),
          deviceId: playback?.deviceId ?? undefined,
        });
        prevSongIdRef.current = selectedSong.id;
        setPlayback(st);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '跳转失败', 'warn');
    }
  };

  const handlePatchSettings = async (patch: Parameters<typeof updateMidiSettings>[0], toast?: string) => {
    try {
      const ov = await updateMidiSettings(patch);
      setOverview(ov);
      setPlayback(ov.playback);
      if (toast) onNotify(toast, 'success');
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '更新设置失败', 'warn');
    }
  };

  const handleToggleTrack = (trackIndex: number) => {
    const next = selectedTracks.includes(trackIndex)
      ? selectedTracks.filter((i) => i !== trackIndex)
      : [...selectedTracks, trackIndex];
    if (next.length === 0) {
      onNotify('至少需要保留一条音轨', 'warn');
      return;
    }
    setSelectedTracks(next);
    if (isPlayingSelected) {
      void handlePatchSettings({ enabledTracks: next });
    }
  };

  const handleTrackPreset = (mode: 'all' | 'melody' | 'drums') => {
    if (!selectedSong) return;
    let next: number[] = [];
    if (mode === 'all') {
      next = selectedSong.tracks.map((t) => t.index);
    } else if (mode === 'drums') {
      next = selectedSong.tracks.filter((t) => t.isPercussion).map((t) => t.index);
      if (!next.length) {
        onNotify('当前曲目没有打击乐（架子鼓）轨道', 'info');
        return;
      }
    } else {
      const nonDrums = selectedSong.tracks.filter((t) => !t.isPercussion);
      if (!nonDrums.length) return;
      const top = [...nonDrums].sort((a, b) => b.noteCount - a.noteCount)[0];
      next = [top.index];
    }
    setSelectedTracks(next);
    if (isPlayingSelected) {
      void handlePatchSettings({ enabledTracks: next });
    }
  };

  const handleImportFiles = async (files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => /\.midi?$/i.test(f.name));
    if (!list.length) {
      onNotify('请选择 .mid 或 .midi 格式的乐谱文件', 'warn');
      return;
    }
    setBusy(true);
    let okCount = 0;
    let lastSong: MidiSongInfo | null = null;
    try {
      for (const f of list) {
        const buf = await f.arrayBuffer();
        const b64 = arrayBufferToBase64(buf);
        const res = await importMidiFile(f.name, b64);
        setOverview(res.overview);
        setPlayback(res.overview.playback);
        lastSong = res.song;
        okCount += 1;
      }
      if (lastSong) setSelectedSongId(lastSong.id);
      onNotify(`成功导入 ${okCount} 首 MIDI 曲目`, 'success');
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '导入 MIDI 失败', 'warn');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSong = async (song: MidiSongInfo) => {
    try {
      const ov = await deleteMidiSong(song.id);
      setOverview(ov);
      setPlayback(ov.playback);
      if (selectedSongId === song.id) {
        setSelectedSongId(ov.songs[0]?.id ?? null);
      }
      onNotify(`已移除曲目：${song.title}`, 'info');
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '删除曲目失败', 'warn');
    }
  };

  const handleExportRust = async () => {
    if (!selectedSong || exporting) return;
    setExporting(true);
    try {
      const res = await exportMidiToRust({
        songId: selectedSong.id,
        enabledTracks: selectedTracks.length ? selectedTracks : selectedSong.tracks.map((t) => t.index),
        customName: exportNameDraft.trim() || undefined,
      });
      setOverview(res.overview);
      setPlayback(res.overview.playback);
      setLastExport({ name: res.exportName, path: res.filePath });
      setExportNameDraft(res.exportName);
      onNotify(`已导出到 Rust 目录：${res.exportName}.mid`, 'success');
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '导出失败', 'warn');
    } finally {
      setExporting(false);
    }
  };

  const copyCmd = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(`已复制${label}，切回游戏按 F1 粘贴回车即可`, 'success');
    } catch {
      onNotify(text, 'info');
    }
  };

  const exportStemPreview =
    lastExport?.name ||
    selectedSong?.exportedName ||
    (exportNameDraft.trim() || selectedSong?.filename.replace(/\.midi?$/i, '') || 'song')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') ||
    'song';
  const playCmd = `instruments.playrecording ${exportStemPreview}`;
  const bindCmd = `bind ${bindKey} "${playCmd}"`;

  const handleSetupLoopMidi = async () => {
    if (setupBusy) return;
    setSetupBusy(true);
    try {
      const res = await setupLoopMidi();
      setOverview(res.overview);
      setPlayback(res.overview.playback);
      onNotify(res.message, 'success');
      if (res.action === 'launched') {
        window.setTimeout(() => void loadOverview(false, true), 1800);
      }
    } catch (e) {
      onNotify(e instanceof Error ? e.message : '调用内置 loopMIDI 失败', 'warn');
    } finally {
      setSetupBusy(false);
    }
  };

  const cycleLoop = () => {
    const cur = playback?.loopMode ?? 'none';
    const next = LOOP_CYCLE[(LOOP_CYCLE.indexOf(cur) + 1) % LOOP_CYCLE.length];
    void handlePatchSettings({ loopMode: next }, `已切换为：${LOOP_LABEL[next]}`);
  };

  return (
    <div class="page page-scroll ins-page">
      {/* 顶部标题 + MIDI 输出设备切换条 */}
      <header class="page-head ins-head">
        <div>
          <h1 class="head-with-icon">
            <Icon name="music" size={20} />
            乐器演奏台
            {overview?.hasVirtualPort ? (
              <span class="tag tag-ok">虚拟 MIDI 就绪 · 可实时直连 Rust</span>
            ) : (
              <span class="tag">本机试听 / 原生导出可用</span>
            )}
          </h1>
          <p>实时 MIDI 演奏（免按 F1 随时播/停/调速）+ Rust 原生 instruments 曲库导出双模式合一 · 100% 官方接口零封号风险</p>
        </div>
        <div class="ins-device-bar">
          <div class="ins-device-select-wrap">
            <span class={`pick-dot ${activeDevice?.isVirtual ? 'is-online' : ''}`} aria-hidden="true" />
            <select
              class="ins-device-select"
              aria-label="选择 MIDI 输出设备"
              value={playback?.deviceId ?? ''}
              onChange={(e) => {
                const id = Number.parseInt((e.target as HTMLSelectElement).value, 10);
                if (!Number.isNaN(id)) {
                  const dev = devices.find((d) => d.id === id);
                  void handlePatchSettings(
                    { deviceId: id },
                    dev ? `已切换输出端口：${dev.name}` : undefined
                  );
                }
              }}
            >
              {devices.length === 0 && <option value="">未检测到 MIDI 输出设备</option>}
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                  {d.isVirtual ? ' (推荐 · Rust 实时演奏)' : d.isSynth ? ' (本机扬声器试听)' : ''}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            title="重新扫描 MIDI 端口与本地曲库"
            onClick={() => void loadOverview(true, false)}
          >
            <Icon name="refresh" size={14} />
            刷新端口
          </button>
          <button
            type="button"
            class={`btn btn-sm ${showSetupGuide || !overview?.hasVirtualPort ? 'btn-track-active' : 'btn-ghost'}`}
            onClick={() => setShowSetupGuide((v) => !v)}
          >
            <Icon name="help" size={14} />
            连接 Rust 引导
          </button>
        </div>
      </header>

      {/* loopMIDI 零门槛配置引导卡片（未检测到虚拟 MIDI 或手动展开时展示） */}
      {(showSetupGuide || (overview && !overview.hasVirtualPort)) && (
        <section class="card ins-guide-card view-in">
          <div class="ins-guide-head">
            <div class="ins-guide-title">
              <Icon name="zap" size={15} />
              <b>30 秒开启「实时 MIDI 直连 Rust 演奏」（无需切游戏按 F1）</b>
              {!overview?.hasVirtualPort && <span class="tag tag-warn">未检测到虚拟 MIDI 端口</span>}
            </div>
            {overview?.hasVirtualPort && (
              <button type="button" class="icon-btn" onClick={() => setShowSetupGuide(false)}>
                <Icon name="close" size={14} />
              </button>
            )}
          </div>
          <div class="ins-guide-steps">
            <div class="ins-guide-step">
              <span class="step">1</span>
              <div>
                <b>{overview?.loopmidiInstalled ? '启动已安装的 loopMIDI' : '一键安装内置虚拟 MIDI 驱动'}</b>
                <p>
                  {overview?.loopmidiInstalled
                    ? '检测到本机已安装 loopMIDI，点下方按钮直接拉起，在窗口左下角点 + 新建一个端口即可。'
                    : '安装包已内置在软件内（免去浏览器下载），点下方按钮完成向导后打开 loopMIDI 点 + 新建端口。'}
                </p>
              </div>
            </div>
            <div class="ins-guide-step">
              <span class="step">2</span>
              <div>
                <b>Rust 游戏内开启原生 MIDI 输入</b>
                <p>游戏内按 <code>Esc → 选项 → 实验性/控制</code> 开启 <b>MIDI Input</b>，手拿任意乐器即可接收信号。</p>
              </div>
            </div>
            <div class="ins-guide-step">
              <span class="step">3</span>
              <div>
                <b>回 ScrapBox 选端口直接点播放</b>
                <p>点右上角「刷新端口」选中 <code>loopMIDI</code>，切歌/暂停/拉进度条零延迟；不想装驱动也可直接用右下角「导出到 Rust 目录」。</p>
              </div>
            </div>
          </div>
          <div class="ins-guide-foot">
            <button
              type="button"
              class="btn btn-primary btn-xs"
              disabled={setupBusy}
              onClick={() => void handleSetupLoopMidi()}
            >
              {setupBusy ? <span class="spinner" /> : <Icon name={overview?.loopmidiInstalled ? 'play' : 'download'} size={12} />}
              {overview?.loopmidiInstalled ? '一键启动 loopMIDI' : '一键安装虚拟 MIDI（已内置，免下载）'}
            </button>
            <button type="button" class="btn btn-ghost btn-xs" onClick={() => void loadOverview(true, false)}>
              <Icon name="refresh" size={12} />
              刷新检测端口
            </button>
            <span class="muted">提示：当前选中 Microsoft GS Wavetable Synth 时可直接用电脑音箱试听效果</span>
          </div>
        </section>
      )}

      {/* 核心演奏台（方案二为主角：进度条、播停切歌、实时变速/移调/音域保护 + 一键导出方案一） */}
      <section class={`card ins-console ${playback?.playing && !playback?.paused ? 'is-playing' : ''}`}>
        <div class="ins-console-top">
          <div class="ins-now-info">
            <div class="ins-now-kicker">
              <span class={`ins-eq-dot ${playback?.playing && !playback?.paused ? 'is-live' : ''}`} aria-hidden="true" />
              <span>
                {playback?.playing
                  ? playback.paused
                    ? '已暂停'
                    : `正在演奏 · ${activeDevice?.name || 'MIDI 输出'}`
                  : '已就绪 · 选择曲目点击播放'}
              </span>
            </div>
            <h2 class="ins-now-title">{selectedMeta?.cleanTitle || '请先导入或选择一首 MIDI 曲目'}</h2>
            {selectedSong && selectedMeta && (
              <div class="ins-now-meta mono-num">
                {selectedMeta.instruments.map((inst) => (
                  <span key={inst} class={`ins-inst-pill ${instrumentTone(inst)}`}>
                    推荐：{inst}
                  </span>
                ))}
                {selectedMeta.isHype && <span class="ins-inst-pill is-hype">燃曲</span>}
                <span>{selectedSong.bpm} BPM</span>
                <span>·</span>
                <span>{selectedSong.tracks.length} 条音轨</span>
                <span>·</span>
                <span>{selectedSong.noteCount.toLocaleString()} 音符</span>
                <span>·</span>
                <span>{formatMs(selectedSong.durationMs)}</span>
              </div>
            )}
          </div>

          <div class="ins-transport">
            <button
              type="button"
              class="ins-tbtn"
              title="上一曲"
              disabled={!songs.length}
              onClick={() => handleStepSong(-1)}
            >
              <Icon name="skipPrev" size={16} />
            </button>
            <button
              type="button"
              class="ins-play-btn"
              title={isPlayingSelected && !playback?.paused ? '暂停' : '开始演奏'}
              disabled={!selectedSong || busy}
              onClick={() => void handlePlayPauseMain()}
            >
              <Icon name={isPlayingSelected && !playback?.paused ? 'pause' : 'play'} size={20} />
            </button>
            <button
              type="button"
              class="ins-tbtn"
              title="停止（并清除卡音）"
              disabled={!playback?.playing}
              onClick={() => void handleStop()}
            >
              <Icon name="stop" size={15} />
            </button>
            <button
              type="button"
              class="ins-tbtn"
              title="下一曲"
              disabled={!songs.length}
              onClick={() => handleStepSong(1)}
            >
              <Icon name="skipNext" size={16} />
            </button>
            <button
              type="button"
              class={`btn btn-ghost btn-xs ${playback?.loopMode !== 'none' ? 'btn-track-active' : ''}`}
              title="切换循环模式"
              onClick={cycleLoop}
            >
              <Icon name="repeat" size={13} />
              {LOOP_LABEL[playback?.loopMode ?? 'none']}
            </button>
          </div>
        </div>

        {/* 可点击拖动进度条 */}
        <div class="ins-scrub-row">
          <span class="mono-num ins-time">{formatMs(isPlayingSelected ? playback?.positionMs ?? 0 : 0)}</span>
          <div
            class="ins-scrub-track"
            role="slider"
            aria-label="演奏进度"
            aria-valuemin={0}
            aria-valuemax={selectedSong?.durationMs ?? 0}
            aria-valuenow={isPlayingSelected ? playback?.positionMs ?? 0 : 0}
            onClick={(e) => void handleScrub(e)}
          >
            <span class="ins-scrub-fill" style={`width:${isPlayingSelected ? progressPct : 0}%`} />
          </div>
          <span class="mono-num ins-time">{formatMs(selectedSong?.durationMs ?? 0)}</span>
        </div>

        {/* 实时演奏调校条（倍速 / 移调 / Rust 音域保护 + 一键导出方案一） */}
        <div class="ins-tuning-bar">
          <div class="ins-tune-group">
            <span class="ins-tune-label">演奏速度</span>
            <input
              type="range"
              min="0.5"
              max="2"
              step="0.05"
              value={playback?.speed ?? 1}
              onInput={(e) => {
                const v = Number.parseFloat((e.target as HTMLInputElement).value);
                if (Number.isFinite(v)) void handlePatchSettings({ speed: v });
              }}
            />
            <button
              type="button"
              class="chip mono-num ins-val-chip"
              title="点击恢复 1.0x 原速"
              onClick={() => void handlePatchSettings({ speed: 1.0 })}
            >
              {(playback?.speed ?? 1).toFixed(2)}x
            </button>
          </div>

          <div class="ins-tune-group">
            <span class="ins-tune-label">移调 (半音)</span>
            <div class="ins-transpose-btns">
              <button
                type="button"
                class="chip mono-num"
                onClick={() => void handlePatchSettings({ transpose: Math.max(-24, (playback?.transpose ?? 0) - 12) })}
              >
                -12
              </button>
              <button
                type="button"
                class="chip mono-num"
                onClick={() => void handlePatchSettings({ transpose: Math.max(-24, (playback?.transpose ?? 0) - 1) })}
              >
                -1
              </button>
              <button
                type="button"
                class="chip mono-num is-selected"
                title="点击复位 0"
                onClick={() => void handlePatchSettings({ transpose: 0 })}
              >
                {(playback?.transpose ?? 0) > 0 ? `+${playback?.transpose}` : playback?.transpose ?? 0}
              </button>
              <button
                type="button"
                class="chip mono-num"
                onClick={() => void handlePatchSettings({ transpose: Math.min(24, (playback?.transpose ?? 0) + 1) })}
              >
                +1
              </button>
              <button
                type="button"
                class="chip mono-num"
                onClick={() => void handlePatchSettings({ transpose: Math.min(24, (playback?.transpose ?? 0) + 12) })}
              >
                +12
              </button>
            </div>
          </div>

          <label class="ins-clamp-toggle" title="自动将超高/超低音折返到 Rust 乐器最舒适的 C2–C7 音域，减少哑音">
            <input
              type="checkbox"
              class="switch"
              checked={playback?.clampRustRange ?? true}
              onChange={(e) => void handlePatchSettings({ clampRustRange: (e.target as HTMLInputElement).checked })}
            />
            <span>Rust 音域保护</span>
          </label>
        </div>

        {playback?.error && (
          <div class="mu-inline-warn">
            <span>演奏异常：{playback.error}</span>
          </div>
        )}
      </section>

      {/* 下方双栏工作区：左侧曲库与拖拽导入 + 右侧音轨混音台 & 方案一原生导出 */}
      <div class="ins-workspace">
        {/* 左栏：曲库与拖拽导入 */}
        <section
          class={`card ins-library-card ${dragOver ? 'is-dragover' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (e.dataTransfer?.files?.length) {
              void handleImportFiles(e.dataTransfer.files);
            }
          }}
        >
          <header class="card-head">
            <div class="roster-title-wrap">
              <h3 class="head-with-icon">
                <Icon name="layers" size={15} />
                MIDI 曲库
              </h3>
              <span class="roster-count mono-num">{songs.length}</span>
            </div>
            <div class="row-actions">
              <input
                ref={fileInputRef}
                type="file"
                accept=".mid,.midi"
                multiple
                style="display:none"
                onChange={(e) => {
                  const files = (e.target as HTMLInputElement).files;
                  if (files && files.length) void handleImportFiles(files);
                  (e.target as HTMLInputElement).value = '';
                }}
              />
              <button
                type="button"
                class="btn btn-primary btn-xs"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
              >
                <Icon name="upload" size={12} />
                导入 .mid 文件
              </button>
            </div>
          </header>

          <div class="ins-lib-toolbar">
            <div class="roster-filter ins-lib-search">
              <Icon name="search" size={13} />
              <input
                type="text"
                value={search}
                placeholder="搜索曲名或文件名…（支持直接拖入 .mid 文件）"
                onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
              />
              {search && (
                <button type="button" class="icon-btn" onClick={() => setSearch('')}>
                  <Icon name="close" size={12} />
                </button>
              )}
            </div>
            <div class="ins-lib-tabs">
              {(
                [
                  ['all', '全部'],
                  ['hype', '燃曲 · 冲锋号'],
                  ['piano', '钢琴'],
                  ['guitar', '吉他 / 电吉他'],
                  ['trumpet', '小号 / 号角'],
                  ['flute', '排箫 / 古风'],
                  ['percussion', '木琴 / 架子鼓'],
                  ['rust', '已导 Rust'],
                ] as Array<[ZoneFilter, string]>
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  class={`chip ins-zone-chip ${k === 'hype' ? 'is-hype-tab' : ''} ${zone === k ? 'is-selected' : ''}`}
                  onClick={() => setZone(k)}
                >
                  <span>{label}</span>
                  <span class="ins-zone-num mono-num">{zoneCounts[k]}</span>
                </button>
              ))}
            </div>
          </div>

          <ul class="ins-song-list">
            {filteredSongs.map((s) => {
              const isSel = selectedSong?.id === s.id;
              const isCurPlay = playback?.playing && playback.songId === s.id;
              const meta = parseSongMeta(s);
              return (
                <li key={s.id} class={`ins-song-row ${isSel ? 'is-selected' : ''} ${isCurPlay ? 'is-playing' : ''}`}>
                  <button
                    type="button"
                    class="ins-song-main"
                    onClick={() => setSelectedSongId(s.id)}
                    onDblClick={() => void handlePlaySong(s)}
                  >
                    <span class={`ins-song-icon ${isCurPlay ? 'is-live' : ''}`}>
                      <Icon name={isCurPlay && !playback?.paused ? 'pause' : 'music'} size={13} />
                    </span>
                    <span class="ins-song-info">
                      <span class="ins-song-title-line">
                        <span class="ins-song-title">{meta.cleanTitle}</span>
                        {meta.isHype && <span class="ins-inst-pill is-hype">燃</span>}
                      </span>
                      <span class="ins-song-sub mono-num">
                        {formatMs(s.durationMs)} · {s.bpm} BPM · {s.tracks.length} 轨
                        {s.exportedName ? ` · 已导出 ${s.exportedName}` : ''}
                      </span>
                    </span>
                    <span class="ins-song-badges">
                      {meta.instruments.map((inst) => (
                        <span key={inst} class={`ins-inst-pill ${instrumentTone(inst)}`}>
                          {inst}
                        </span>
                      ))}
                    </span>
                  </button>
                  <div class="ins-song-actions">
                    <button
                      type="button"
                      class="icon-btn"
                      title="立即演奏"
                      onClick={() => void handlePlaySong(s)}
                    >
                      <Icon name="play" size={13} />
                    </button>
                    {s.source !== 'builtin' && (
                      <button
                        type="button"
                        class="icon-btn is-danger"
                        title="删除文件"
                        onClick={() => void handleDeleteSong(s)}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
            {filteredSongs.length === 0 && (
              <li class="ins-empty-drop">
                <Icon name="upload" size={18} />
                <p>拖入任意 <code>.mid</code> 乐谱文件到这里，即可立即试听、实时演奏或导出给 Rust</p>
              </li>
            )}
          </ul>
        </section>

        {/* 右栏：音轨混音台 + 方案一 Rust 原生导出 */}
        <div class="ins-right-col">
          {/* 右上：音轨开关混音台 */}
          <section class="card ins-tracks-card">
            <header class="card-head">
              <div class="roster-title-wrap">
                <h3 class="head-with-icon">
                  <Icon name="activity" size={15} />
                  音轨分轨控制
                </h3>
                {selectedSong && (
                  <span class="roster-count mono-num">
                    已启 {selectedTracks.length}/{selectedSong.tracks.length}
                  </span>
                )}
              </div>
              {selectedSong && selectedSong.tracks.length > 1 && (
                <div class="ins-preset-btns">
                  <button type="button" class="chip" onClick={() => handleTrackPreset('all')}>
                    全选
                  </button>
                  <button type="button" class="chip" onClick={() => handleTrackPreset('melody')}>
                    仅主旋律
                  </button>
                  <button type="button" class="chip" onClick={() => handleTrackPreset('drums')}>
                    仅鼓点
                  </button>
                </div>
              )}
            </header>

            {selectedSong ? (
              <ul class="ins-track-list">
                {selectedSong.tracks.map((tr) => {
                  const enabled = selectedTracks.includes(tr.index);
                  return (
                    <li key={tr.index} class={`ins-track-row ${enabled ? '' : 'is-muted'}`}>
                      <label class="ins-track-label">
                        <input
                          type="checkbox"
                          class="switch"
                          checked={enabled}
                          onChange={() => handleToggleTrack(tr.index)}
                        />
                        <div class="ins-track-meta">
                          <div class="ins-track-name-line">
                            <b>{tr.name}</b>
                            {tr.isPercussion && <span class="tag tag-warn">架子鼓轨</span>}
                          </div>
                          <span class="muted mono-num">
                            {tr.instrument} · {tr.noteCount} 音符 · {midiNoteName(tr.minNote)}–{midiNoteName(tr.maxNote)}
                          </span>
                        </div>
                      </label>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p class="muted empty-text">选择左侧任意曲目查看并开关音轨（支持多人合奏分轨导出）。</p>
            )}
          </section>

          {/* 右下：方案一 · Rust 原生 instruments 目录一键导出 & 快捷键命令 */}
          <section class="card ins-export-card">
            <header class="card-head">
              <h3 class="head-with-icon">
                <Icon name="folder" size={15} />
                Rust 原生曲库导出（方案一 · 零驱动）
              </h3>
              <button
                type="button"
                class="btn btn-ghost btn-xs"
                onClick={() =>
                  void openRustInstrumentsDir().catch((e) =>
                    onNotify(e instanceof Error ? e.message : '打开目录失败', 'warn')
                  )
                }
              >
                <Icon name="folder" size={12} />
                打开目录
              </button>
            </header>

            <div class="ins-export-path">
              <span class="pref-label">Rust 乐器目录（自动检测 Steam 路径，可手动覆盖）</span>
              <div class="archive-path-row">
                <input
                  type="text"
                  class="track-input mono-num"
                  value={rustDirDraft}
                  placeholder={overview?.rustInstrumentsDir || 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Rust\\instruments'}
                  onInput={(e) => setRustDirDraft((e.target as HTMLInputElement).value)}
                />
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  onClick={() => void handlePatchSettings({ customRustDir: rustDirDraft }, '已保存 Rust 乐器目录')}
                >
                  保存
                </button>
              </div>
            </div>

            <div class="ins-export-action-row">
              <input
                type="text"
                class="track-input mono-num"
                value={exportNameDraft}
                placeholder={`导出英文名（默认 ${exportStemPreview}）`}
                onInput={(e) => setExportNameDraft((e.target as HTMLInputElement).value)}
              />
              <button
                type="button"
                class="btn btn-primary btn-sm"
                disabled={!selectedSong || exporting}
                onClick={() => void handleExportRust()}
              >
                {exporting ? <span class="spinner" /> : <Icon name="download" size={13} />}
                一键导出到游戏
              </button>
            </div>

            <div class="ins-cmd-box">
              <div class="ins-cmd-row">
                <span class="ins-cmd-tag">F1 播放</span>
                <code class="mono-num">{playCmd}</code>
                <button type="button" class="btn btn-ghost btn-xs" onClick={() => void copyCmd(playCmd, '播放指令')}>
                  <Icon name="copy" size={12} />
                  复制
                </button>
              </div>
              <div class="ins-cmd-row">
                <span class="ins-cmd-tag">快捷键</span>
                <select
                  class="ins-key-pick mono-num"
                  value={bindKey}
                  aria-label="绑定按键"
                  onChange={(e) => setBindKey((e.target as HTMLSelectElement).value)}
                >
                  {BIND_KEYS.map((k) => (
                    <option key={k} value={k}>
                      {k.toUpperCase()}
                    </option>
                  ))}
                </select>
                <code class="mono-num">{bindCmd}</code>
                <button type="button" class="btn btn-ghost btn-xs" onClick={() => void copyCmd(bindCmd, '快捷键绑定指令')}>
                  <Icon name="copy" size={12} />
                  复制
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
