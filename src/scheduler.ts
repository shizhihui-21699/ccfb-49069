import {
  Batch, Bin, DepotConfig, Move, RotationTaskInfo, ScheduleResult, isDueForRotation,
} from './types';
import { validateSchedule } from './validate';

/** 仓内占用者(在库批次 或 已排定的新粮预定) */
interface Occupant {
  batchId: string;
  variety: string;
  year: number;
  quantity: number;
  kind: 'original' | 'reserved';
}

/** 仓位状态(带时间: 占用者几周到位的 / 从几周起空的) */
interface BinState {
  occ: Occupant | null;
  /** 占用者入仓周, 年初就在库为 0 */
  occFrom: number;
  /** 空仓起始周(仅空仓时有意义), 年初就空为 0 */
  emptyFrom: number;
}

interface Task {
  batch: Batch;
  reason: '不宜存轮换' | '到期轮换';
  intakeVariety: string;
  intakeQuantity: number;
}

/** 库存区间调整 [from, to) */
interface StockDelta { from: number; to: number; delta: number }

interface OccChange { binId: string; prev: BinState; next: BinState }
interface RelocChange { batchId: string; prevBin: string; nextBin: string }

/** 一个完整的放置方案(出仓+补新+可能的一串腾挪), 可整体应用/撤销 */
interface Option {
  moves: Move[];
  occ: OccChange[];
  reloc: RelocChange[];
  stock: StockDelta[];
}

interface RelocMove { occ: Occupant; fromBin: string; toBin: string }
interface RelocPlan { moves: RelocMove[]; bins: string[] }

interface InboundPlacement {
  targetBin: string;
  inWeek: number;
  shiftWeek: number | null;
  reloc: RelocMove[];
}

/** 搜索节点预算, 防止病态数据下长时间空转 */
const NODE_BUDGET = 500_000;

/**
 * 全年轮换排仓。
 *
 * 排法(深度优先 + 回溯):
 *  1. 生成轮换任务: 不宜存的排在最前(当期先轮出), 其余按入库年份从老到新;
 *  2. 逐个任务枚举"第几周出仓 × 新粮进哪个仓 × 第几周进仓";
 *  3. 新粮优先直接进空仓(含刚轮出的本仓); 没有合适空仓时,
 *     自动生成腾挪链 —— 把别的仓的在库粮挪进空出来的仓, 腾出仓容接新粮,
 *     连锁腾挪最多 maxShiftDepth 级;
 *  4. 每个方案落子前校验: 熏蒸窗不动仓、周末在库不跌破最低线;
 *     走不通就撤销上一步换方案(回溯);
 *  5. 全部任务排定后, 用独立校验器逐周复核, 有错即判失败。
 */
export function planRotation(bins: Bin[], batches: Batch[], config: DepotConfig): ScheduleResult {
  const W = config.weeksPerYear;
  const maxShiftDepth = config.maxShiftDepth ?? 2;
  const binById = new Map(bins.map(b => [b.id, b] as const));
  const batchById = new Map(batches.map(b => [b.id, b] as const));

  const frozen = (binId: string, week: number) =>
    config.fumigations.some(f => f.binId === binId && week >= f.startWeek && week <= f.endWeek);
  const earliestOpenWeek = (binId: string, fromWeek: number): number | null => {
    for (let w = Math.max(1, fromWeek); w <= W; w++) if (!frozen(binId, w)) return w;
    return null;
  };

  // ---- 初始仓位 ----
  const binStates = new Map<string, BinState>();
  for (const b of bins) binStates.set(b.id, { occ: null, occFrom: 0, emptyFrom: 0 });
  const batchLocation = new Map<string, string>();
  let initialStock = 0;
  for (const ba of batches) {
    const st = binStates.get(ba.binId);
    if (!st || st.occ) {
      return failure(`初始数据错误: 仓 ${ba.binId} 被多个批次占用或不存在`, config);
    }
    st.occ = {
      batchId: ba.id, variety: ba.variety, year: ba.storageYear,
      quantity: ba.quantity, kind: 'original',
    };
    st.emptyFrom = Infinity;
    batchLocation.set(ba.id, ba.binId);
    initialStock += ba.quantity;
  }
  /** 每周周末在库(1..W), 随放置动态增减 */
  const stock = new Array<number>(W + 2).fill(initialStock);
  const moves: Move[] = [];

  // ---- 轮换任务: 不宜存优先, 其余按年份从老到新 ----
  const tasks: Task[] = batches
    .filter(ba => ba.quality === '不宜存' || isDueForRotation(ba, config))
    .map<Task>(ba => ({
      batch: ba,
      reason: ba.quality === '不宜存' ? '不宜存轮换' : '到期轮换',
      intakeVariety: config.intakeOverrides?.[ba.id]?.variety ?? ba.variety,
      intakeQuantity: config.intakeOverrides?.[ba.id]?.quantity ?? ba.quantity,
    }))
    .sort((a, b) => {
      const pa = a.reason === '不宜存轮换' ? 0 : 1;
      const pb = b.reason === '不宜存轮换' ? 0 : 1;
      return pa - pb || a.batch.storageYear - b.batch.storageYear;
    });
  const taskInfos: RotationTaskInfo[] = tasks.map(t => ({
    batchId: t.batch.id,
    variety: t.batch.variety,
    storageYear: t.batch.storageYear,
    quantity: t.batch.quantity,
    reason: t.reason,
  }));

  const stockOK = (d: StockDelta) => {
    for (let w = d.from; w < d.to; w++) {
      if (stock[w] + d.delta < config.minTotalStock) return false;
    }
    return true;
  };
  const applyStock = (d: StockDelta, sign: 1 | -1) => {
    for (let w = d.from; w < d.to; w++) stock[w] += sign * d.delta;
  };

  /**
   * 腾挪方案: 把占用者 occ 从 fromBin 挪到别的仓。
   * alsoEmpty/alsoEmptyFrom: 即将因轮出而空出来的仓(本周起空), 也算空仓。
   */
  function* relocationPlans(
    occ: Occupant, fromBin: string,
    excluded: ReadonlySet<string>,
    alsoEmpty: string, alsoEmptyFrom: number,
    taskBinId: string, depth: number,
  ): Generator<RelocPlan> {
    void alsoEmptyFrom;
    // 直接挪进空仓(按仓容从小到大, 减少碎片)
    for (const b of [...bins].sort((x, y) => x.capacity - y.capacity)) {
      if (b.id === fromBin || excluded.has(b.id)) continue;
      const st = binStates.get(b.id)!;
      if (st.occ !== null && b.id !== alsoEmpty) continue;
      if (b.capacity < occ.quantity) continue;
      yield { moves: [{ occ, fromBin, toBin: b.id }], bins: [fromBin, b.id] };
    }
    if (depth >= maxShiftDepth) return;
    // 连锁: 目标仓也有粮, 先把那仓的粮再挪走
    for (const b of [...bins].sort((x, y) => x.capacity - y.capacity)) {
      if (b.id === fromBin || b.id === taskBinId || excluded.has(b.id)) continue;
      if (b.capacity < occ.quantity) continue;
      const st = binStates.get(b.id)!;
      if (!st.occ || st.occ.kind !== 'original') continue;
      if (batchById.get(st.occ.batchId)?.quality === '不宜存') continue; // 不宜存的不折腾, 当期直接轮出
      const subExcluded = new Set(excluded);
      subExcluded.add(b.id);
      subExcluded.add(fromBin);
      for (const sub of relocationPlans(st.occ, b.id, subExcluded, alsoEmpty, alsoEmptyFrom, taskBinId, depth + 1)) {
        yield { moves: [{ occ, fromBin, toBin: b.id }, ...sub.moves], bins: [fromBin, b.id, ...sub.bins] };
      }
    }
  }

  /** 新粮入仓方案: 优先进空仓, 其次腾挪 */
  function* inboundPlacements(
    lot: Occupant, outWeek: number, taskBinId: string,
  ): Generator<InboundPlacement> {
    // 1) 直接入空仓(含刚轮出的本仓)
    for (const b of [...bins].sort((x, y) => x.capacity - y.capacity)) {
      const st = binStates.get(b.id)!;
      if (st.occ !== null && b.id !== taskBinId) continue;
      if (b.capacity < lot.quantity) continue;
      const from = b.id === taskBinId ? outWeek : Math.max(outWeek, st.emptyFrom);
      const inW = earliestOpenWeek(b.id, from);
      if (inW !== null) yield { targetBin: b.id, inWeek: inW, shiftWeek: null, reloc: [] };
    }
    // 2) 腾挪: 新粮进被占仓, 原粮挪走
    for (const b of [...bins].sort((x, y) => x.capacity - y.capacity)) {
      if (b.id === taskBinId || b.capacity < lot.quantity) continue;
      const st = binStates.get(b.id)!;
      if (!st.occ || st.occ.kind !== 'original') continue;
      if (batchById.get(st.occ.batchId)?.quality === '不宜存') continue;
      const occ = st.occ;
      for (const plan of relocationPlans(occ, b.id, new Set([b.id]), taskBinId, outWeek, taskBinId, 1)) {
        // 连锁腾挪同一周完成: 找所有涉及仓都可作业、且各仓到时已腾空/到位的最早一周
        const involved = [b.id, ...plan.bins];
        let shiftW: number | null = null;
        for (let w = 1; w <= W; w++) {
          if (involved.some(id => frozen(id, w))) continue;
          const ready = plan.moves.every(mv => {
            if (binStates.get(mv.fromBin)!.occFrom > w) return false;
            const toEmptyFrom = mv.toBin === taskBinId
              ? outWeek
              : binStates.get(mv.toBin)!.emptyFrom;
            return toEmptyFrom <= w;
          });
          if (ready) { shiftW = w; break; }
        }
        if (shiftW === null) continue;
        const inW = earliestOpenWeek(b.id, Math.max(outWeek, shiftW));
        if (inW === null) continue;
        yield { targetBin: b.id, inWeek: inW, shiftWeek: shiftW, reloc: plan.moves };
      }
    }
  }

  function buildOption(
    task: Task, taskBinId: string, taskOcc: Occupant, lot: Occupant,
    outW: number, p: InboundPlacement, deltas: StockDelta[],
  ): Option {
    const mv: Move[] = [];
    mv.push({
      seq: 0, type: 'OUT', week: outW, binId: taskBinId, batchId: task.batch.id,
      variety: taskOcc.variety, year: taskOcc.year, quantity: taskOcc.quantity, note: task.reason,
    });
    for (const r of p.reloc) {
      mv.push({
        seq: 0, type: 'SHIFT_OUT', week: p.shiftWeek!, binId: r.fromBin, batchId: r.occ.batchId,
        variety: r.occ.variety, year: r.occ.year, quantity: r.occ.quantity, note: '腾挪',
      });
      mv.push({
        seq: 0, type: 'SHIFT_IN', week: p.shiftWeek!, binId: r.toBin, batchId: r.occ.batchId,
        variety: r.occ.variety, year: r.occ.year, quantity: r.occ.quantity, note: '腾挪',
      });
    }
    mv.push({
      seq: 0, type: 'IN', week: p.inWeek, binId: p.targetBin, batchId: lot.batchId,
      variety: lot.variety, year: lot.year, quantity: lot.quantity, note: '补新粮',
    });

    const occChanges: OccChange[] = [];
    const touch = (binId: string) => {
      let c = occChanges.find(x => x.binId === binId);
      if (!c) {
        const st = binStates.get(binId)!;
        c = { binId, prev: { ...st }, next: { ...st } };
        occChanges.push(c);
      }
      return c;
    };
    const tc = touch(taskBinId);
    tc.next.occ = null; tc.next.occFrom = 0; tc.next.emptyFrom = outW;
    const relocChanges: RelocChange[] = [];
    for (const r of p.reloc) {
      const from = touch(r.fromBin);
      from.next.occ = null; from.next.occFrom = 0; from.next.emptyFrom = p.shiftWeek!;
      const to = touch(r.toBin);
      to.next.occ = r.occ; to.next.occFrom = p.shiftWeek!; to.next.emptyFrom = Infinity;
      relocChanges.push({ batchId: r.occ.batchId, prevBin: r.fromBin, nextBin: r.toBin });
    }
    const t = touch(p.targetBin);
    t.next.occ = lot; t.next.occFrom = p.inWeek; t.next.emptyFrom = Infinity;

    return { moves: mv, occ: occChanges, reloc: relocChanges, stock: deltas };
  }

  /** 枚举一个轮换任务的全部可行放置方案 */
  function* taskOptions(task: Task): Generator<Option> {
    const taskBinId = batchLocation.get(task.batch.id)!;
    const taskSt = binStates.get(taskBinId)!;
    const taskOcc = taskSt.occ!;
    const q = task.batch.quantity;
    const lot: Occupant = {
      batchId: `new-${task.batch.id}`, variety: task.intakeVariety,
      year: config.year, quantity: task.intakeQuantity, kind: 'reserved',
    };
    // 刚挪进来的批次同一周不再动
    let startWeek = taskSt.occFrom > 0 ? taskSt.occFrom + 1 : 1;
    // 不宜存的必须先于到期的轮出: 到期任务的出仓周不早于已排不宜存任务的最晚出仓周
    if (task.reason === '到期轮换') {
      const floor = moves.reduce(
        (acc, m) => (m.type === 'OUT' && m.note === '不宜存轮换' ? Math.max(acc, m.week) : acc), 0,
      );
      startWeek = Math.max(startWeek, floor);
    }
    for (let outW = startWeek; outW <= W; outW++) {
      if (frozen(taskBinId, outW)) continue;
      for (const p of inboundPlacements(lot, outW, taskBinId)) {
        const deltas: StockDelta[] = [
          { from: outW, to: p.inWeek, delta: -q },                          // 出后到补前的缺口
          { from: p.inWeek, to: W + 1, delta: task.intakeQuantity - q },    // 补新后的净变化
        ];
        if (!deltas.every(stockOK)) continue;
        yield buildOption(task, taskBinId, taskOcc, lot, outW, p, deltas);
      }
    }
  }

  const apply = (o: Option) => {
    for (const m of o.moves) moves.push(m);
    for (const c of o.occ) binStates.set(c.binId, { ...c.next });
    for (const r of o.reloc) batchLocation.set(r.batchId, r.nextBin);
    for (const d of o.stock) applyStock(d, 1);
  };
  const undo = (o: Option) => {
    for (let i = 0; i < o.moves.length; i++) moves.pop();
    for (const c of o.occ) binStates.set(c.binId, { ...c.prev });
    for (const r of o.reloc) batchLocation.set(r.batchId, r.prevBin);
    for (const d of o.stock) applyStock(d, -1);
  };

  let nodes = 0;
  const solve = (idx: number): boolean => {
    if (idx === tasks.length) return true;
    for (const opt of taskOptions(tasks[idx])) {
      if (++nodes > NODE_BUDGET) return false;
      apply(opt);
      if (solve(idx + 1)) return true;
      undo(opt);
    }
    return false;
  };

  if (!solve(0)) {
    return failure(
      nodes > NODE_BUDGET
        ? '搜索超出节点预算仍未排定, 请检查数据或放宽约束(仓容/最低库存/熏蒸窗口)'
        : '在现有约束下排不出全年计划: 可能是空仓不够且无可腾挪、最低库存线过高、或熏蒸窗口封死了必经仓位',
      config, taskInfos,
    );
  }

  // 输出: 按周排序, 同周内先出后入
  const typeOrder: Record<Move['type'], number> = { SHIFT_OUT: 0, OUT: 1, SHIFT_IN: 2, IN: 3 };
  moves.sort((a, b) => a.week - b.week || typeOrder[a.type] - typeOrder[b.type] || a.binId.localeCompare(b.binId));
  moves.forEach((m, i) => { m.seq = i + 1; });

  const stockByWeek = Array.from({ length: W }, (_, i) => ({ week: i + 1, stock: stock[i + 1] }));

  // 独立校验器复核
  const issues = validateSchedule(bins, batches, config, moves);
  const violations = issues.filter(i => i.level === '错误').map(i => i.message);
  const warnings = issues.filter(i => i.level === '警告').map(i => i.message);
  if (violations.length > 0) {
    return {
      ok: false, message: '排产结果未通过复核, 请反馈开发排查', tasks: taskInfos,
      moves, stockByWeek, violations, warnings,
    };
  }
  return {
    ok: true, message: `排定完成: ${tasks.length} 个轮换任务, ${moves.length} 条作业指令`,
    tasks: taskInfos, moves, stockByWeek, violations, warnings,
  };
}

function failure(message: string, config: DepotConfig, tasks: RotationTaskInfo[] = []): ScheduleResult {
  return {
    ok: false, message, tasks,
    moves: [],
    stockByWeek: Array.from({ length: config.weeksPerYear }, (_, i) => ({ week: i + 1, stock: 0 })),
    violations: [message], warnings: [],
  };
}
