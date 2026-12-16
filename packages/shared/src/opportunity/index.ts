/**
 * 机会榜 v2.3 判据引擎（docs/23-机会发现与判断体系-v2.md）。
 *
 * 使用方式：`import { runOpportunityPipeline } from "@horizons/shared/opportunity"`
 * 该子路径独立导出，不并入根 barrel——避免与榜单评分的同名符号冲突。
 */

export * from "./types";
export * from "./params";
export * from "./normalize";
export * from "./evidence";
export * from "./score";
export * from "./gates";
export * from "./decision";
export * from "./lifecycle";
export * from "./contract";
export * from "./pipeline";
export * from "./batch";
