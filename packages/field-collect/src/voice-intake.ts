/**
 * VoiceIntake — 录音入库与转写。
 *
 * 铁律 11：原始语音字节先经 Archive.put 永久存档，再谈转写。
 * 任何候选卡片的 evidence 都必须能回溯到这份原始字节 ——
 * 转写文本本身永不入库，它只是通往原始语音的临时中间产物。
 *
 * 转写器是注入接口：本模块不含真实 ASR（采集链路全程中文口述，
 * 本来就为了绕开缅语 ASR 这个最弱环节）。开发/测试期用
 * StubTranscriber 喂固定文本；生产实现由 apps 接入层注入。
 */

import type { Archive, SnapshotId } from '@xcrossify/core';

/** 一段已存档的语音及其转写结果。 */
export interface IntakeResult {
  /** 原始语音字节的存档 ID —— 候选卡片 evidence 必须引用它。 */
  readonly snapshotId: SnapshotId;
  /** 中文转写文本。 */
  readonly transcriptZh: string;
}

/**
 * 转写器契约：录音字节 -> 中文文本。
 * 实现方必须保证 lang === 'zh'（缅语 ASR 不在本链路内）。
 */
export interface Transcriber {
  transcribe(input: {
    readonly bytes: Uint8Array;
    readonly contentType: string;
    readonly lang: 'zh';
  }): Promise<{ readonly textZh: string }>;
}

/** 开发/测试用：固定文本转写器，不做任何音频处理。 */
export class StubTranscriber implements Transcriber {
  constructor(private readonly textZh: string) {}

  async transcribe(): Promise<{ readonly textZh: string }> {
    return { textZh: this.textZh };
  }
}

export class VoiceIntake {
  constructor(
    private readonly archive: Archive,
    private readonly transcriber: Transcriber,
  ) {}

  /**
   * 录音字节 -> 存档 -> 转写。
   * 存档失败则整体失败，不存在「只转写不存档」的路径。
   */
  async ingest(input: {
    readonly bytes: Uint8Array;
    readonly contentType: string;
    /** 采集端标识（设备 / 员工工号），写入 RawSnapshot.origin。 */
    readonly origin: string;
    readonly capturedAt?: Date;
    readonly meta?: Record<string, string>;
  }): Promise<IntakeResult> {
    if (input.bytes.length === 0) {
      throw new Error('录音字节为空 —— 无法存档，拒绝继续。');
    }
    const snapshot = await this.archive.put({
      contentType: input.contentType,
      bytes: input.bytes,
      origin: input.origin,
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
      ...(input.capturedAt !== undefined ? { capturedAt: input.capturedAt } : {}),
    });
    const { textZh } = await this.transcriber.transcribe({
      bytes: input.bytes,
      contentType: input.contentType,
      lang: 'zh',
    });
    return { snapshotId: snapshot.id, transcriptZh: textZh };
  }
}
