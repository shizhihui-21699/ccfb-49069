/** 品质检验结论 */
export type QualityConclusion = '宜存' | '不宜存';

/** 仓房 */
export interface Bin {
  id: string;
  /** 仓容(吨) */
  capacity: number;
}

/** 在库批次 */
export interface Batch {
  id: string;
  binId: string;
  /** 品种: 小麦/稻谷/玉米... */
  variety: string;
  /** 入库年份 */
  storageYear: number;
  /** 数量(吨) */
  quantity: number;
  quality: QualityConclusion;
}

/** 熏蒸作业窗口(周, 闭区间), 期间该仓任何作业都不能动 */
export interface FumigationWindow {
  binId: string;
  startWeek: number;
  endWeek: number;
}

/** 补新粮的自定义(默认与轮出批次同品种同数量) */
export interface IntakeOverride {
  variety: string;
  quantity: number;
}

export interface DepotConfig {
  /** 计划年度 */
  year: number;
  /** 全年周数(排产粒度) */
  weeksPerYear: number;
  /** 最低在库总量(吨): 全年任何一周周末在库不得跌破 */
  minTotalStock: number;
  /** 各品种储存年限(年), 到期必须轮换 */
  maxStorageYears: Record<string, number>;
  fumigations: FumigationWindow[];
  /** 按批次自定义补新粮的品种/数量(如增储、调整品种结构) */
  intakeOverrides?: Record<string, IntakeOverride>;
  /** 连锁腾挪最大级数, 默认 2 */
  maxShiftDepth?: number;
}

export type MoveType =
  | 'OUT'       // 轮出(卖给市场/加工, 粮离库)
  | 'IN'        // 轮入(补新粮, 粮进库)
  | 'SHIFT_OUT' // 腾挪: 移出原仓(粮不离库)
  | 'SHIFT_IN'; // 腾挪: 移入新仓(粮不离库)

/** 一条作业指令 */
export interface Move {
  seq: number;
  type: MoveType;
  /** 作业周(1..weeksPerYear) */
  week: number;
  binId: string;
  batchId: string;
  variety: string;
  /** 粮食的入库年份(新粮=计划年度) */
  year: number;
  quantity: number;
  note?: string;
}

export interface RotationTaskInfo {
  batchId: string;
  variety: string;
  storageYear: number;
  quantity: number;
  reason: '不宜存轮换' | '到期轮换';
}

export interface ScheduleResult {
  ok: boolean;
  message: string;
  tasks: RotationTaskInfo[];
  /** 全年作业计划, 按周排序 */
  moves: Move[];
  /** 每周周末在库总量 */
  stockByWeek: { week: number; stock: number }[];
  /** 校验错误(ok=false 时的原因) */
  violations: string[];
  /** 校验警告(不阻断, 供主任参考) */
  warnings: string[];
}

/** 批次是否到期(达到储存年限) */
export function isDueForRotation(batch: Batch, config: DepotConfig): boolean {
  const limit = config.maxStorageYears[batch.variety];
  return limit !== undefined && config.year - batch.storageYear >= limit;
}
