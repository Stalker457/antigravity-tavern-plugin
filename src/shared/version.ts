/**
 * 插件版本号单点读取模块（零第三方依赖、Node 与浏览器通用）。
 *
 * 唯一真相源为仓库根目录 `package.json` 的 `version` 字段，由构建脚本
 * （`scripts/build.mjs`）、测试脚本（`scripts/test.mjs`）及 `vitest.config.mts`
 * 在编译期通过 `define.__AGY_PLUGIN_VERSION__` 静态注入。
 */

declare const __AGY_PLUGIN_VERSION__: string | undefined;

export const AGY_PLUGIN_VERSION: string =
  typeof __AGY_PLUGIN_VERSION__ === 'string' && __AGY_PLUGIN_VERSION__
    ? __AGY_PLUGIN_VERSION__
    : '0.0.0-dev';
