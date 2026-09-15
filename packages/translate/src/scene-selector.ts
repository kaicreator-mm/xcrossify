/**
 * SceneSelector — 场景选择 UI 的后端。
 *
 * 场景主库在公共翻译服务，这里只做透传与按 domain 过滤。
 * 不缓存、不落库：场景是公共资源，本模块不维护副本（避免双主库）。
 */

import type { Scene, SceneDomain, TranslationService } from '@xcrossify/translation-client';

export class SceneSelector {
  constructor(private readonly service: TranslationService) {}

  /** 全部场景（含 DRAFT / DEPRECATED），供管理界面使用。 */
  listScenes(): Promise<readonly Scene[]> {
    return this.service.listScenes();
  }

  /** 只返回 ACTIVE 场景，供对外翻译界面使用 —— 停用场景不得被新请求选中。 */
  async listActiveScenes(): Promise<readonly Scene[]> {
    return (await this.service.listScenes()).filter((s) => s.status === 'ACTIVE');
  }

  /** 按领域过滤。`activeOnly` 默认 true，避免把草稿场景摆上对外界面。 */
  async listScenesByDomain(domain: SceneDomain, activeOnly = true): Promise<readonly Scene[]> {
    const all = await this.service.listScenes();
    return all.filter((s) => s.domain === domain && (!activeOnly || s.status === 'ACTIVE'));
  }

  /** 单个场景详情，未找到返回 null（铁律 8：不推断填充）。 */
  getScene(sceneId: string): Promise<Scene | null> {
    return this.service.getScene(sceneId);
  }
}
