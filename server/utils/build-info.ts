/**
 * File: server/utils/build-info.ts
 * Purpose: 采集「当前进程运行的是哪次构建」的来源信息。
 *
 * 背景: 生产以容器镜像发布, 若只看业务日志, 无法判断某个修复是否已随镜像上线
 * (典型症状: 改动已 push, 但线上报错文本仍与修复前完全一致)。
 * Railway 部署时会注入 RAILWAY_* 环境变量, 据此可直接定位到具体 commit 与部署 ID;
 * 非 Railway 环境(本地/其他平台)一律回退为 "local", 不阻塞启动。
 */

/** 构建来源信息, 所有字段均可安全写入日志 */
export interface BuildInfo {
  /** 镜像对应的 Git commit, 本地运行时为 "local" */
  commit: string;
  /** 短 commit, 便于肉眼比对 */
  commitShort: string;
  /** 部署分支 */
  branch: string;
  /** 平台侧部署 ID */
  deploymentId: string;
  /** 平台侧服务名 */
  serviceName: string;
  /** 平台侧环境名 */
  environment: string;
  /** Node 版本 */
  nodeVersion: string;
  /** 进程启动时刻(ISO8601), 与 commit 结合可判断新旧进程切换时间 */
  processStartedAt: string;
}

const UNKNOWN = "unknown";

function readEnv(key: string, fallback: string): string {
  const value = process.env[key];
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

/**
 * 读取当前进程的构建来源信息。
 * 纯读环境变量, 无副作用, 可在任意启动日志点调用。
 */
export function getBuildInfo(): BuildInfo {
  const commit = readEnv("RAILWAY_GIT_COMMIT_SHA", "local");

  return {
    commit,
    commitShort: commit === "local" ? "local" : commit.slice(0, 7),
    branch: readEnv("RAILWAY_GIT_BRANCH", UNKNOWN),
    deploymentId: readEnv("RAILWAY_DEPLOYMENT_ID", UNKNOWN),
    serviceName: readEnv("RAILWAY_SERVICE_NAME", UNKNOWN),
    environment: readEnv("RAILWAY_ENVIRONMENT_NAME", readEnv("NODE_ENV", UNKNOWN)),
    nodeVersion: process.version,
    processStartedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  };
}
