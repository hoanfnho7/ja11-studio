import { t } from './i18n';
import {
  BAND_COUNT,
  DEFAULT_NEUTRAL_BANDS,
  EQ_PRESET_NAMES,
  Ja11HardwareState,
  PeqBand,
  PeqSnapshot,
  REPORT_ID,
  cloneSnapshot,
  encodeBandLivePacket,
  encodeCommitFlashPacket,
  encodeFactoryResetPeqPacket,
  encodeMasterGainLivePacket,
  normalizeBand,
  normalizeMasterGain,
  parseInputReport,
  requestBandPacket,
  requestDeviceVolumePacket,
  requestEqPresetPacket,
  requestFirmwareVersionPacket,
  requestInlineControlPacket,
  requestMasterGainPacket,
  requestSampleRatePacket,
  requestUacModePacket,
  setDeviceVolumePacket,
  setEqPresetPacket,
  setInlineControlPacket,
  setUacModePacket,
  snapshotsEqual,
} from './ja11Protocol';

export interface Ja11Transport {
  readonly kind: 'webhid' | 'android-usb';
  readonly isSupported: boolean;
  connect(
    onReport: (data: Uint8Array) => void,
    onDisconnect: () => void,
    options?: { silentOnly?: boolean },
  ): Promise<{ productName: string; productId?: number }>;
  disconnect(): Promise<void>;
  sendReport(payload: Uint8Array): Promise<void>;
}

export interface EngineState {
  hardware: Ja11HardwareState;
  livePeq: PeqSnapshot;
  savedFlashSnapshot: PeqSnapshot | null;
  originalPresetBeforePreview: number | null;
  hasUnsavedRamChanges: boolean;
  isSyncing: boolean;
  lastMessage: string;
}

type StateListener = (state: EngineState) => void;

/**
 * Matches official FiiO Web Control (`w3e = { 100: [Z.JADEAUDIO_JA11, ...] }` + `sendReportAndListen`):
 * Waits for device ACK report (or short timeout) + 110ms pacing so packets never collide!
 */
const DEFAULT_COMMAND_GAP_MS = 110;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bandsIdentical(a: PeqBand, b: PeqBand): boolean {
  return a.type === b.type && a.freq === b.freq && a.gain === b.gain && a.q === b.q;
}

export class Ja11LiveSyncEngine {
  private readonly commandGapMs: number;
  private transport: Ja11Transport | null = null;
  private lastTransportFactory: (() => Ja11Transport) | null = null;
  private listeners = new Set<StateListener>();

  private pendingAck: { command: number; resolve: () => void } | null = null;
  private lastSentRamSnapshot: PeqSnapshot | null = null;
  private lastSentAt = 0;
  private expectingUsbRestart: false | 'flash' | 'mic' | 'uac' = false;
  private reconnectGeneration = 0;

  // Coalescing live-preview queue (RAM only — never writes flash!)
  private dirtyBands = new Map<number, PeqBand>();
  private dirtyMasterGain: number | null = null;
  private dirtyVolume: number | null = null;
  private pumpRunning = false;

  private state: EngineState = {
    hardware: {
      connected: false,
      transportName: 'none',
      productName: t('Chưa kết nối JA11', 'JA11 Disconnected'),
      firmwareVersion: '--',
      sampleRate: '--',
      deviceVolume: 36,
      inlineControl: true,
      eqPreset: 3,
      uacMode: 1,
    },
    livePeq: {
      masterGain: -3.0,
      bands: [
        { type: 'LSQ', freq: 75, gain: 2.0, q: 0.71 },
        { type: 'PK', freq: 210, gain: -1.8, q: 1.1 },
        { type: 'PK', freq: 900, gain: 1.0, q: 1.0 },
        { type: 'PK', freq: 4000, gain: -2.0, q: 2.2 },
        { type: 'HSQ', freq: 8500, gain: -1.5, q: 0.71 },
      ],
    },
    savedFlashSnapshot: null,
    originalPresetBeforePreview: null,
    hasUnsavedRamChanges: false,
    isSyncing: false,
    lastMessage: t(
      'Sẵn sàng — Cắm FiiO JA11 vào cổng USB để bắt đầu chỉnh DSP trực tiếp.',
      'Ready — Plug in FiiO JA11 via USB to start live DSP tuning.',
    ),
  };

  constructor(commandGapMs = DEFAULT_COMMAND_GAP_MS) {
    this.commandGapMs = commandGapMs;
  }

  getState(): EngineState {
    return this.state;
  }

  subscribe(fn: StateListener): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  private emit(patch?: Partial<EngineState>) {
    if (patch) {
      this.state = { ...this.state, ...patch };
    }
    const hasUnsaved =
      this.state.hardware.connected &&
      this.state.savedFlashSnapshot !== null &&
      !snapshotsEqual(this.state.livePeq, this.state.savedFlashSnapshot);
    this.state = { ...this.state, hasUnsavedRamChanges: hasUnsaved };
    for (const fn of this.listeners) fn(this.state);
  }

  /**
   * Sends a HID report and waits for the JA11's acknowledgement inputreport (like FiiO's sendReportAndListen)
   * plus minimum gap pacing so commands execute deterministically without dropping or resetting USB.
   */
  private async sendAndListen(packet: Uint8Array, ackTimeoutMs = 450): Promise<boolean> {
    if (!this.transport) throw new Error(t('JA11 chưa kết nối.', 'JA11 is not connected.'));
    const elapsed = performance.now() - this.lastSentAt;
    if (elapsed < this.commandGapMs) {
      await sleep(this.commandGapMs - elapsed);
    }
    if (!this.transport) throw new Error(t('JA11 đã ngắt kết nối.', 'JA11 disconnected.'));

    const cmd = packet[4];
    const ackPromise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingAck?.resolve === done) {
          this.pendingAck = null;
        }
        resolve(false);
      }, Math.min(ackTimeoutMs, Math.max(40, this.commandGapMs * 4)));

      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.pendingAck = { command: cmd, resolve: done };
    });

    await this.transport.sendReport(packet);
    const acked = await ackPromise;
    this.lastSentAt = performance.now();
    return acked;
  }

  async connectWith(
    transport: Ja11Transport,
    factory?: () => Ja11Transport,
    options?: { silentOnly?: boolean; preserveSnapshot?: PeqSnapshot; preservePresetCode?: number },
  ): Promise<void> {
    if (!options?.silentOnly) {
      // User clicked manual Connect -> immediately cancel any background silent-reconnect loop!
      this.reconnectGeneration++;
    }
    if (factory) this.lastTransportFactory = factory;
    if (this.transport) {
      const prevFactory = this.lastTransportFactory;
      await this.disconnect();
      this.lastTransportFactory = prevFactory;
    }
    if (!options?.silentOnly) {
      this.emit({
        isSyncing: true,
        lastMessage: t('Đang mở kết nối USB tới FiiO JA11...', 'Opening USB connection to FiiO JA11...'),
      });
    }

    try {
      const info = await transport.connect(
        (report) => this.handleIncomingReport(report),
        () => void this.handleUnexpectedDisconnect(),
        { silentOnly: options?.silentOnly },
      );
      this.transport = transport;
      this.lastSentAt = 0;
      this.state = {
        ...this.state,
        hardware: {
          ...this.state.hardware,
          connected: true,
          transportName: transport.kind,
          productName: info.productName || 'JadeAudio JA11',
          // Ground truth from actual USB PID: 0x0101 = UAC 1.0, 0x0102 = UAC 2.0
          ...(info.productId === 0x0101 ? { uacMode: 0 } : info.productId === 0x0102 ? { uacMode: 1 } : {}),
        },
      };

      if (options?.preserveSnapshot) {
        await this.readFullDeviceState(false);
        this.state = {
          ...this.state,
          savedFlashSnapshot: cloneSnapshot(this.state.livePeq),
          originalPresetBeforePreview: options.preservePresetCode ?? this.state.hardware.eqPreset,
        };
        this.emit({
          isSyncing: false,
          lastMessage: t(
            '✅ Đã lưu cứng vào chip Flash JA11 & tự động kết nối lại thành công!',
            '✅ Saved to JA11 Flash ROM & auto-reconnected!',
          ),
        });
      } else {
        this.emit({
          lastMessage: t(
            'Đã kết nối! Đang đọc cấu hình hiện tại từ JA11...',
            'Connected! Reading current DSP state from JA11...',
          ),
        });
        await this.readFullDeviceState(true);
      }
    } catch (err) {
      this.transport = null;
      if (!options?.silentOnly) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emit({
          isSyncing: false,
          lastMessage: t(`Không thể kết nối JA11: ${msg}`, `Failed to connect JA11: ${msg}`),
        });
      }
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.expectingUsbRestart = false;
    this.dirtyBands.clear();
    this.dirtyMasterGain = null;
    this.dirtyVolume = null;
    this.lastSentRamSnapshot = null;
    if (this.transport) {
      try {
        await this.transport.disconnect();
      } catch {
        // ignore
      }
      this.transport = null;
    }
    this.emit({
      hardware: {
        ...this.state.hardware,
        connected: false,
        transportName: 'none',
      },
      savedFlashSnapshot: null,
      originalPresetBeforePreview: null,
      isSyncing: false,
      lastMessage: t('Đã ngắt kết nối JA11.', 'Disconnected from JA11.'),
    });
  }

  private async handleUnexpectedDisconnect() {
    this.transport = null;
    this.dirtyBands.clear();
    this.dirtyMasterGain = null;
    this.dirtyVolume = null;
    this.lastSentRamSnapshot = null;

    const restartReason = this.expectingUsbRestart;
    const savedSnap = this.state.savedFlashSnapshot ? cloneSnapshot(this.state.savedFlashSnapshot) : undefined;
    const savedPreset = this.state.hardware.eqPreset;
    this.expectingUsbRestart = false;
    const myGen = ++this.reconnectGeneration;

    const statusMsg =
      restartReason === 'flash'
        ? t(
            'Chip JA11 đang chớp khởi động lại (~1s) sau khi ghi Flash — đang tự kết nối lại...',
            'JA11 is briefly rebooting (~1s) after Flash save — reconnecting...',
          )
        : restartReason === 'mic'
          ? t(
              '✅ Đã đổi Inline Mic — JA11 vừa khởi động lại USB. Chờ ~2 giây rồi bấm "Kết nối JA11".',
              '✅ Inline Mic updated — JA11 restarted USB. Wait ~2s then click "Connect JA11".',
            )
          : restartReason === 'uac'
            ? t(
                '✅ Đã gửi lệnh đổi chuẩn UAC — JA11 vừa khởi động lại USB (đổi PID). Chờ ~2 giây rồi bấm "Kết nối JA11" để chọn lại thiết bị.',
                '✅ UAC mode command sent — JA11 restarted USB (PID changed). Wait ~2s then click "Connect JA11".',
              )
            : t(
                'JA11 vừa ngắt kết nối USB. Bấm Kết nối FiiO JA11 để kết nối lại.',
                'JA11 USB disconnected. Click Connect FiiO JA11 to reconnect.',
              );

    this.emit({
      hardware: {
        ...this.state.hardware,
        connected: false,
        transportName: 'none',
      },
      isSyncing: false,
      lastMessage: statusMsg,
    });

    if (restartReason === 'flash' && this.lastTransportFactory) {
      const factory = this.lastTransportFactory;
      // Single clean retry after Windows settles (no aggressive IPC polling storm!)
      for (const delay of [1400, 1800]) {
        await sleep(delay);
        if (myGen !== this.reconnectGeneration || this.state.hardware.connected) return;
        try {
          const fresh = factory();
          await this.connectWith(fresh, factory, {
            silentOnly: true,
            preserveSnapshot: savedSnap,
            preservePresetCode: savedPreset,
          });
          return;
        } catch {
          // retry once more or let user click Connect
        }
      }
    }

    if (myGen === this.reconnectGeneration && !this.state.hardware.connected && restartReason === 'flash') {
      this.emit({
        isSyncing: false,
        savedFlashSnapshot: null,
        originalPresetBeforePreview: null,
        lastMessage: t(
          'Đã ghi Flash xong! Bấm "Kết nối FiiO JA11" để tiếp tục chỉnh.',
          'Flash save complete! Click "Connect FiiO JA11" to continue.',
        ),
      });
    }
  }

  private handleIncomingReport(raw: Uint8Array) {
    const hasId = raw[0] === REPORT_ID && (raw[1] === 0xbb || raw[1] === 0xaa);
    const cmdByte = raw[hasId ? 5 : 4];

    if (this.pendingAck && this.pendingAck.command === cmdByte) {
      const done = this.pendingAck.resolve;
      this.pendingAck = null;
      done();
    }

    const parsed = parseInputReport(raw);
    if (!parsed) return;

    const hw = { ...this.state.hardware };
    const peq = cloneSnapshot(this.state.livePeq);

    switch (parsed.type) {
      case 'deviceVolume':
        hw.deviceVolume = parsed.value;
        break;
      case 'sampleRate':
        hw.sampleRate = parsed.value;
        break;
      case 'firmwareVersion':
        hw.firmwareVersion = `v${parsed.value}`;
        break;
      case 'inlineControl':
        hw.inlineControl = parsed.value;
        break;
      case 'eqPreset':
        hw.eqPreset = parsed.code;
        break;
      case 'uacMode':
        hw.uacMode = parsed.code;
        break;
      case 'masterGain':
        peq.masterGain = parsed.value;
        break;
      case 'band':
        if (parsed.index >= 0 && parsed.index < BAND_COUNT) {
          peq.bands[parsed.index] = parsed.value;
        }
        break;
    }

    this.state = {
      ...this.state,
      hardware: hw,
      livePeq: peq,
    };
    this.emit();
  }

  async readEqCurveFromDevice(): Promise<void> {
    if (!this.transport) return;
    const gotMg = await this.sendAndListen(requestMasterGainPacket());
    if (!gotMg && this.transport) {
      await this.sendAndListen(requestMasterGainPacket());
    }
    for (let i = 0; i < BAND_COUNT; i++) {
      if (!this.transport) break;
      const gotBand = await this.sendAndListen(requestBandPacket(i));
      if (!gotBand && this.transport) {
        await this.sendAndListen(requestBandPacket(i));
      }
    }
    this.lastSentRamSnapshot = cloneSnapshot(this.state.livePeq);
  }

  async readFullDeviceState(captureSnapshot = false): Promise<void> {
    if (!this.transport) return;
    this.emit({ isSyncing: true });

    const headerQueries = [
      requestUacModePacket(),
      requestInlineControlPacket(),
      requestDeviceVolumePacket(),
      requestEqPresetPacket(),
      requestSampleRatePacket(),
      requestFirmwareVersionPacket(),
    ];

    for (const pkt of headerQueries) {
      if (!this.transport) break;
      await this.sendAndListen(pkt);
    }

    await this.readEqCurveFromDevice();

    if (this.state.hardware.eqPreset === 4) {
      // EQ Off -> show flat 0 dB curve visually while keeping snapshot safe
      this.state = {
        ...this.state,
        livePeq: { masterGain: 0, bands: cloneSnapshot({ masterGain: 0, bands: DEFAULT_NEUTRAL_BANDS }).bands },
      };
    }

    if (captureSnapshot) {
      this.state = {
        ...this.state,
        savedFlashSnapshot: cloneSnapshot(this.state.livePeq),
        originalPresetBeforePreview: this.state.hardware.eqPreset,
      };
    }

    this.emit({
      isSyncing: false,
      lastMessage: captureSnapshot
        ? t(
            'Đã đồng bộ & sao lưu Profile gốc — kéo thả đồ thị hoặc chọn Chế độ để nghe ngay!',
            'Synced & backed up chip curve — drag nodes or pick any profile for instant live RAM audio!',
          )
        : t('Đã đồng bộ trạng thái từ JA11.', 'Synced state from JA11.'),
    });
  }

  /**
   * Switches between JA11's 5 hardware EQ modes (0=Vocal, 1=Classic, 2=Bass, 3=User 1, 4=Off)
   * AND immediately reads back the active mode's 5 bands + Master Gain from JA11 onto the graph
   * (matching official fiiocontrol.fiio.com my-device behavior!).
   */
  async setEqMode(presetCode: number): Promise<void> {
    const modeName = EQ_PRESET_NAMES[presetCode] ?? `Mode ${presetCode}`;

    // Wait for any live drag packets to drain first
    while (this.pumpRunning) {
      await sleep(30);
    }

    this.dirtyBands.clear();
    this.dirtyMasterGain = null;

    this.state = {
      ...this.state,
      hardware: { ...this.state.hardware, eqPreset: presetCode },
    };

    if (!this.transport || !this.state.hardware.connected) {
      if (presetCode === 4) {
        this.state = {
          ...this.state,
          livePeq: { masterGain: 0, bands: cloneSnapshot({ masterGain: 0, bands: DEFAULT_NEUTRAL_BANDS }).bands },
        };
      }
      this.emit({
        lastMessage: t(
          `Đã chọn chế độ ${modeName} (cắm JA11 để áp dụng phần cứng).`,
          `Selected ${modeName} (connect JA11 to apply).`,
        ),
      });
      return;
    }

    this.emit({
      isSyncing: true,
      lastMessage: t(
        `Đang chuyển JA11 sang chế độ "${modeName}" & đọc thông số...`,
        `Switching JA11 to "${modeName}" & syncing curve...`,
      ),
    });

    try {
      await this.sendAndListen(setEqPresetPacket(presetCode));
      await this.sendAndListen(requestEqPresetPacket());

      if (presetCode === 4) {
        // Off / Bypass mode -> show flat 0dB curve on graph
        this.state = {
          ...this.state,
          livePeq: { masterGain: 0, bands: cloneSnapshot({ masterGain: 0, bands: DEFAULT_NEUTRAL_BANDS }).bands },
        };
        this.lastSentRamSnapshot = null;
      } else {
        // Vocal (0), Classic (1), Bass (2), or User 1 (3): read actual bands & masterGain from JA11!
        await this.readEqCurveFromDevice();
      }

      this.emit({
        isSyncing: false,
        lastMessage:
          presetCode === 4
            ? t('Đã tắt EQ (Bypass phẳng 0 dB).', 'EQ Off (Flat 0 dB Hardware Bypass).')
            : t(
                `Đã kích hoạt chế độ "${modeName}" trên JA11 và hiển thị đáp tuyến lên đồ thị!`,
                `Activated "${modeName}" on JA11 and synced response curve!`,
              ),
      });
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      this.emit({
        isSyncing: false,
        lastMessage: t(`Lỗi chuyển chế độ ${modeName}: ${m}`, `Failed to switch mode ${modeName}: ${m}`),
      });
    }
  }

  updateBandLive(index: number, patch: Partial<PeqBand>) {
    const nextBands = this.state.livePeq.bands.map((b, i) =>
      i === index ? normalizeBand({ ...b, ...patch }, b.freq) : b,
    ) as [PeqBand, PeqBand, PeqBand, PeqBand, PeqBand];

    const wasNonUserMode = this.state.hardware.eqPreset !== 3;
    this.state = {
      ...this.state,
      livePeq: {
        ...this.state.livePeq,
        bands: nextBands,
      },
    };
    this.emit();

    if (this.transport && this.state.hardware.connected) {
      if (wasNonUserMode) {
        // Copy all 5 bands into User 1 RAM when customizing from Vocal/Classic/Bass/Off
        for (let i = 0; i < BAND_COUNT; i++) {
          this.dirtyBands.set(i, nextBands[i]);
        }
        this.dirtyMasterGain = this.state.livePeq.masterGain;
      } else {
        this.dirtyBands.set(index, nextBands[index]);
      }
      void this.runLivePump();
    }
  }

  updateMasterGainLive(masterGain: number) {
    const normalized = normalizeMasterGain(masterGain);
    this.state = {
      ...this.state,
      livePeq: {
        ...this.state.livePeq,
        masterGain: normalized,
      },
    };
    this.emit();

    if (this.transport && this.state.hardware.connected) {
      this.dirtyMasterGain = normalized;
      void this.runLivePump();
    }
  }

  applySnapshotLive(snapshot: PeqSnapshot, label?: string) {
    const next = cloneSnapshot(snapshot);
    this.state = {
      ...this.state,
      livePeq: next,
    };
    this.emit({
      lastMessage: this.state.hardware.connected
        ? t(`Đang nạp Profile "${label || 'Custom'}" lên RAM JA11...`, `Loading "${label || 'Custom'}" into JA11 RAM...`)
        : t(
            `Đã nạp "${label || 'Custom'}" lên bàn chỉnh (Cắm JA11 để nghe Live).`,
            `Loaded "${label || 'Custom'}" (connect JA11 for live audio).`,
          ),
    });

    if (this.transport && this.state.hardware.connected) {
      const prev = this.state.hardware.eqPreset === 3 ? this.lastSentRamSnapshot : null;
      for (let i = 0; i < BAND_COUNT; i++) {
        if (!prev || !bandsIdentical(prev.bands[i], next.bands[i])) {
          this.dirtyBands.set(i, next.bands[i]);
        } else {
          this.dirtyBands.delete(i);
        }
      }
      if (!prev || prev.masterGain !== next.masterGain) {
        this.dirtyMasterGain = next.masterGain;
      } else {
        this.dirtyMasterGain = null;
      }
      void this.runLivePump(
        label
          ? t(
              `Đang nghe thử Live trên RAM: "${label}" (Chưa ghi đè gốc)`,
              `Live RAM preview active: "${label}" (Flash untouched)`,
            )
          : undefined,
      );
    }
  }

  updateDeviceVolumeLive(volume: number) {
    const v = Math.max(0, Math.min(60, Math.round(volume)));
    this.state = {
      ...this.state,
      hardware: {
        ...this.state.hardware,
        deviceVolume: v,
      },
    };
    this.emit();

    if (this.transport && this.state.hardware.connected) {
      this.dirtyVolume = v;
      void this.runLivePump();
    }
  }

  private async runLivePump(completionMessage?: string): Promise<void> {
    if (this.pumpRunning) return;
    this.pumpRunning = true;

    try {
      while (
        this.transport &&
        this.state.hardware.connected &&
        (this.dirtyVolume !== null || this.dirtyMasterGain !== null || this.dirtyBands.size > 0)
      ) {
        if (this.dirtyVolume !== null) {
          const vol = this.dirtyVolume;
          this.dirtyVolume = null;
          await this.sendAndListen(setDeviceVolumePacket(vol));
          continue;
        }

        if (this.state.hardware.eqPreset !== 3 && (this.dirtyMasterGain !== null || this.dirtyBands.size > 0)) {
          await this.sendAndListen(setEqPresetPacket(3));
          this.state = {
            ...this.state,
            hardware: { ...this.state.hardware, eqPreset: 3 },
          };
          this.emit();
          continue;
        }

        const firstEntry = this.dirtyBands.entries().next();
        if (!firstEntry.done) {
          const [bandIdx, bandVal] = firstEntry.value;
          this.dirtyBands.delete(bandIdx);
          await this.sendAndListen(encodeBandLivePacket(bandIdx, bandVal));
          if (!this.lastSentRamSnapshot) {
            this.lastSentRamSnapshot = cloneSnapshot(this.state.livePeq);
          } else {
            this.lastSentRamSnapshot.bands[bandIdx] = { ...bandVal };
          }
          continue;
        }

        if (this.dirtyMasterGain !== null) {
          const mg = this.dirtyMasterGain;
          this.dirtyMasterGain = null;
          await this.sendAndListen(encodeMasterGainLivePacket(mg));
          if (!this.lastSentRamSnapshot) {
            this.lastSentRamSnapshot = cloneSnapshot(this.state.livePeq);
          } else {
            this.lastSentRamSnapshot.masterGain = mg;
          }
        }
      }

      if (completionMessage && this.state.hardware.connected) {
        this.emit({ lastMessage: completionMessage });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emit({ lastMessage: t(`Lỗi truyền gói tin Live: ${msg}`, `Live HID stream error: ${msg}`) });
    } finally {
      this.pumpRunning = false;
    }
  }

  async revertToSavedSnapshot(): Promise<void> {
    if (!this.state.savedFlashSnapshot) {
      this.applySnapshotLive({ masterGain: 0, bands: DEFAULT_NEUTRAL_BANDS }, t('Mặc định phẳng (0 dB)', 'Flat Reference (0 dB)'));
      return;
    }

    const snap = cloneSnapshot(this.state.savedFlashSnapshot);
    if (
      this.state.originalPresetBeforePreview !== null &&
      this.state.originalPresetBeforePreview !== 3
    ) {
      await this.setEqMode(this.state.originalPresetBeforePreview);
      this.emit({
        lastMessage: t(
          'Đã khôi phục nguyên trạng Chế độ gốc (không hề bị ghi đè)!',
          'Reverted to original chip mode (untouched)!',
        ),
      });
      return;
    }

    this.applySnapshotLive(snap, t('Profile gốc trong JA11', 'Original JA11 Curve'));
  }

  /**
   * Commits the active EQ mode (0=Vocal, 1=Classic, 2=Bass, 3=User 1, 4=Off) to JA11 Flash.
   * Matches official fiiocontrol.fiio.com: ONLY writes custom 5-band params if currently on User 1 (3),
   * and passes the active preset code to RX(activePreset) so Vocal/Classic/Bass are preserved!
   */
  async commitToFlash(): Promise<void> {
    if (!this.transport || !this.state.hardware.connected) {
      throw new Error(t('Chưa kết nối JA11 qua USB.', 'JA11 is not connected via USB.'));
    }

    while (this.pumpRunning) {
      await sleep(30);
    }

    const activePreset = this.state.hardware.eqPreset;
    const modeName = EQ_PRESET_NAMES[activePreset] ?? `Mode ${activePreset}`;
    const snap = cloneSnapshot(this.state.livePeq);
    this.emit({
      isSyncing: true,
      lastMessage: t(
        `Đang ghi cứng chế độ "${modeName}" vào chip nhớ Flash JA11...`,
        `Committing "${modeName}" permanently to JA11 SPI Flash...`,
      ),
    });

    if (activePreset === 3) {
      for (let i = 0; i < BAND_COUNT; i++) {
        if (!this.lastSentRamSnapshot || !bandsIdentical(this.lastSentRamSnapshot.bands[i], snap.bands[i])) {
          await this.sendAndListen(encodeBandLivePacket(i, snap.bands[i]));
        }
      }
      if (!this.lastSentRamSnapshot || this.lastSentRamSnapshot.masterGain !== snap.masterGain) {
        await this.sendAndListen(encodeMasterGainLivePacket(snap.masterGain));
      }
    }

    this.lastSentRamSnapshot = cloneSnapshot(snap);
    this.state = {
      ...this.state,
      savedFlashSnapshot: snap,
      originalPresetBeforePreview: activePreset,
    };
    this.expectingUsbRestart = 'flash';

    try {
      await this.transport.sendReport(encodeCommitFlashPacket(activePreset));
    } catch {
      // Device may immediately begin SPI flash erase & USB reboot
    }

    // Keep expectingUsbRestart true for 2.5s in case USB disconnect arrives slightly later
    await sleep(1200);
    if (this.state.hardware.connected && this.expectingUsbRestart) {
      this.expectingUsbRestart = false;
      this.emit({
        isSyncing: false,
        lastMessage: t(
          `✅ Đã lưu cứng chế độ "${modeName}" vào bộ nhớ Flash JA11!`,
          `✅ Saved "${modeName}" permanently to JA11 Flash ROM!`,
        ),
      });
    }
  }

  async setInlineMic(enabled: boolean): Promise<void> {
    if (!this.transport || !this.state.hardware.connected) return;
    while (this.pumpRunning) {
      await sleep(30);
    }
    this.dirtyBands.clear();
    this.dirtyMasterGain = null;
    this.dirtyVolume = null;
    this.expectingUsbRestart = 'mic';

    this.emit({
      hardware: { ...this.state.hardware, inlineControl: enabled },
      isSyncing: true,
      lastMessage: enabled
        ? t(
            'Đang BẬT Inline Mic — JA11 sẽ tự khởi động lại USB (~2 giây)...',
            'Enabling Inline Mic — JA11 will restart USB (~2s)...',
          )
        : t(
            'Đang TẮT Inline Mic — JA11 sẽ tự khởi động lại USB (~2 giây)...',
            'Disabling Inline Mic — JA11 will restart USB (~2s)...',
          ),
    });

    const activeTransport = this.transport;
    try {
      // Fire-and-forget write: JA11 reboots immediately upon receiving 0x12, so NEVER stall waiting for ACK!
      await activeTransport.sendReport(setInlineControlPacket(enabled));
    } catch {
      // Expected if USB disconnects mid-write as chip resets
    }

    // Explicitly close old HID handle cleanly so Windows doesn't leave a zombie handle blocking future toggles!
    await sleep(180);
    if (this.transport === activeTransport) {
      try {
        await activeTransport.disconnect();
      } catch {
        // ignore
      }
      if (this.transport === activeTransport) {
        void this.handleUnexpectedDisconnect();
      }
    }
  }

  async setUacMode(modeCode: number): Promise<void> {
    if (!this.transport || !this.state.hardware.connected) return;
    while (this.pumpRunning) {
      await sleep(30);
    }
    const target = modeCode ? 1 : 0;
    this.dirtyBands.clear();
    this.dirtyMasterGain = null;
    this.dirtyVolume = null;
    this.expectingUsbRestart = 'uac';

    this.emit({
      hardware: { ...this.state.hardware, uacMode: target },
      isSyncing: true,
      lastMessage:
        target === 0
          ? t(
              'Đang chuyển sang UAC 1.0 (PID 0x0101) — chờ JA11 khởi động lại USB rồi bấm Kết nối lại...',
              'Switching to UAC 1.0 (PID 0x0101) — wait for USB restart then click Connect...',
            )
          : t(
              'Đang chuyển sang UAC 2.0 (PID 0x0102) — chờ JA11 khởi động lại USB rồi bấm Kết nối lại...',
              'Switching to UAC 2.0 (PID 0x0102) — wait for USB restart then click Connect...',
            ),
    });

    const activeTransport = this.transport;
    try {
      await activeTransport.sendReport(setUacModePacket(target));
    } catch {
      // Expected if USB disconnects mid-write
    }

    // Close old HID handle cleanly right away so Chrome WebHID doesn't freeze during PID swap!
    await sleep(180);
    if (this.transport === activeTransport) {
      try {
        await activeTransport.disconnect();
      } catch {
        // ignore
      }
      if (this.transport === activeTransport) {
        void this.handleUnexpectedDisconnect();
      }
    }
  }

  async factoryResetPeq(): Promise<void> {
    while (this.pumpRunning) {
      await sleep(30);
    }
    this.dirtyBands.clear();
    this.dirtyMasterGain = null;

    if (!this.transport || !this.state.hardware.connected) {
      this.applySnapshotLive(
        { masterGain: 0, bands: DEFAULT_NEUTRAL_BANDS },
        t('Khôi phục mặc định (0 dB)', 'Factory Default (0 dB)'),
      );
      return;
    }

    this.emit({
      isSyncing: true,
      lastMessage: t(
        'Đang khôi phục thông số PEQ xuất xưởng cho JA11...',
        'Resetting JA11 PEQ to factory flat...',
      ),
    });
    try {
      await this.sendAndListen(encodeFactoryResetPeqPacket());
      await this.readEqCurveFromDevice();
      this.emit({
        isSyncing: false,
        lastMessage: t(
          'Đã khôi phục thông số EQ xuất xưởng trên JA11!',
          'Factory PEQ reset complete on JA11!',
        ),
      });
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      this.emit({
        isSyncing: false,
        lastMessage: t(`Lỗi khôi phục gốc: ${m}`, `Factory reset error: ${m}`),
      });
    }
  }
}

export const ja11Engine = new Ja11LiveSyncEngine();
