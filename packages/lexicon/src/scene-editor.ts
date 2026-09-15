/**
 * 场景编辑器 —— authoring 草稿，不产生运行时使用。
 *
 * 边界（铁律级）：场景的「生效版本」主库在公共翻译服务。
 * 任何运行时的场景读取（翻译编排、风险闸门）一律走
 * TranslationService.getScene / listScenes，本类的本地 CRUD 只是
 * 编辑与审批草稿，不得被翻译链路当作事实来源。
 */

import type { Scene, TranslationService } from '@xcrossify/translation-client';

export type SceneDraftContent = Omit<Scene, 'id' | 'version'>;

export class UnknownSceneError extends Error {
  constructor(readonly sceneId: string) {
    super(`未知场景草稿：${sceneId}`);
    this.name = 'UnknownSceneError';
  }
}

export class DuplicateSceneError extends Error {
  constructor(readonly sceneId: string) {
    super(`场景草稿 ID 重复：${sceneId}`);
    this.name = 'DuplicateSceneError';
  }
}

export class SceneEditor {
  private readonly scenes = new Map<string, Scene>();

  /**
   * @param newId 草稿 id 生成器，可注入（测试与迁移用稳定 id）。
   */
  constructor(private readonly newId: () => string = () => crypto.randomUUID()) {}

  /** 新建草稿：version 从 1 开始。 */
  create(content: SceneDraftContent): Scene {
    const scene: Scene = { ...content, id: this.newId(), version: 1 };
    this.scenes.set(scene.id, scene);
    return scene;
  }

  /** 以既定 id 落草稿（测试与从公共服务导出草稿时用）。 */
  register(scene: Scene): void {
    if (this.scenes.has(scene.id)) throw new DuplicateSceneError(scene.id);
    this.scenes.set(scene.id, scene);
  }

  getDraft(id: string): Scene | undefined {
    return this.scenes.get(id);
  }

  listDrafts(): readonly Scene[] {
    return [...this.scenes.values()];
  }

  /** 内容变更：除 id 外任意字段可改，version 一律自增 —— 草稿历史可比对。 */
  update(id: string, patch: Partial<SceneDraftContent>): Scene {
    const cur = this.scenes.get(id);
    if (!cur) throw new UnknownSceneError(id);
    const next: Scene = { ...cur, ...patch, id: cur.id, version: cur.version + 1 };
    this.scenes.set(id, next);
    return next;
  }

  remove(id: string): void {
    if (!this.scenes.delete(id)) throw new UnknownSceneError(id);
  }

  /**
   * 读取生效场景：永远穿透到公共服务，不使用本地草稿。
   * 保留这个入口是为了让调用点在类型层就接错不到本地 Map 上。
   */
  getEffectiveScene(service: TranslationService, sceneId: string): Promise<Scene | null> {
    return service.getScene(sceneId);
  }
}
