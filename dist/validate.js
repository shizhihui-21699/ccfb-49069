"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.validateSchedule = validateSchedule;
const types_1 = require("./types");
/**
 * 独立校验器: 不看排产过程, 只按周逐条模拟作业指令, 复核全部硬约束:
 *  1. 一仓一批(不混品种、不混年份) —— 入仓前仓必须已腾空
 *  2. 不超仓容
 *  3. 熏蒸窗口期内仓位不动
 *  4. 每周周末在库总量不低于最低线
 *  5. 不宜存/到期批次全部轮出, 且不宜存的先于到期的轮出
 */
function validateSchedule(bins, batches, config, moves) {
    const issues = [];
    const err = (message) => issues.push({ level: '错误', message });
    const warn = (message) => issues.push({ level: '警告', message });
    const W = config.weeksPerYear;
    const binById = new Map(bins.map(b => [b.id, b]));
    const batchById = new Map(batches.map(b => [b.id, b]));
    const frozen = (binId, week) => config.fumigations.some(f => f.binId === binId && week >= f.startWeek && week <= f.endWeek);
    const occ = new Map();
    for (const b of bins)
        occ.set(b.id, null);
    let stock = 0;
    for (const ba of batches) {
        if (!binById.has(ba.binId))
            err(`初始数据: 批次 ${ba.id} 所在仓 ${ba.binId} 不存在`);
        else if (occ.get(ba.binId))
            err(`初始数据: 仓 ${ba.binId} 已混放多个批次`);
        else if (ba.quantity > binById.get(ba.binId).capacity)
            err(`初始数据: 批次 ${ba.id} 超过仓 ${ba.binId} 仓容`);
        else
            occ.set(ba.binId, { batchId: ba.id, variety: ba.variety, year: ba.storageYear, quantity: ba.quantity });
        stock += ba.quantity;
    }
    const byWeek = new Map();
    for (const m of moves) {
        if (m.week < 1 || m.week > W)
            err(`作业#${m.seq}: 第${m.week}周超出计划年度`);
        if (!binById.has(m.binId))
            err(`作业#${m.seq}: 仓 ${m.binId} 不存在`);
        const list = byWeek.get(m.week) ?? [];
        list.push(m);
        byWeek.set(m.week, list);
    }
    // 同一周内: 先腾挪出/轮出, 再腾挪入/轮入
    const order = { SHIFT_OUT: 0, OUT: 1, SHIFT_IN: 2, IN: 3 };
    for (let w = 1; w <= W; w++) {
        const ms = (byWeek.get(w) ?? []).slice().sort((a, b) => order[a.type] - order[b.type]);
        for (const m of ms) {
            if (frozen(m.binId, w)) {
                err(`第${w}周: 仓 ${m.binId} 正在熏蒸, 不得安排${m.type === 'OUT' || m.type === 'IN' ? '轮换' : '腾挪'}作业`);
            }
            const cur = occ.get(m.binId) ?? null;
            if (m.type === 'OUT' || m.type === 'SHIFT_OUT') {
                if (!cur) {
                    err(`第${w}周: 仓 ${m.binId} 是空仓, 无粮可出(批次 ${m.batchId})`);
                }
                else if (cur.batchId !== m.batchId || cur.variety !== m.variety
                    || cur.year !== m.year || cur.quantity !== m.quantity) {
                    err(`第${w}周: 仓 ${m.binId} 在库为批次 ${cur.batchId}, 与出仓指令批次 ${m.batchId} 不符`);
                }
                else {
                    occ.set(m.binId, null);
                }
                if (m.type === 'OUT')
                    stock -= m.quantity;
            }
            else {
                const bin = binById.get(m.binId);
                if (cur) {
                    err(`第${w}周: 仓 ${m.binId} 未腾空即入批次 ${m.batchId}, 造成混品种/混年份`);
                }
                else if (bin && m.quantity > bin.capacity) {
                    err(`第${w}周: 批次 ${m.batchId} ${m.quantity}吨 超过仓 ${m.binId} 仓容 ${bin.capacity}吨`);
                }
                else {
                    occ.set(m.binId, { batchId: m.batchId, variety: m.variety, year: m.year, quantity: m.quantity });
                }
                if (m.type === 'IN')
                    stock += m.quantity;
            }
        }
        if (stock < config.minTotalStock) {
            err(`第${w}周末: 在库总量 ${stock}吨 跌破最低线 ${config.minTotalStock}吨`);
        }
    }
    // 轮换完成性
    for (const ba of batches) {
        const mustRotate = ba.quality === '不宜存' || (0, types_1.isDueForRotation)(ba, config);
        const out = moves.find(m => m.type === 'OUT' && m.batchId === ba.id);
        if (mustRotate && !out)
            err(`批次 ${ba.id}(${ba.variety}${ba.storageYear}年) 应轮未轮`);
        if (!mustRotate && out)
            warn(`批次 ${ba.id} 未到期也不是不宜存, 却被安排轮出`);
    }
    // 不宜存必须先于到期批次轮出
    const badOutWeeks = moves
        .filter(m => m.type === 'OUT' && batchById.get(m.batchId)?.quality === '不宜存')
        .map(m => m.week);
    const normalOutWeeks = moves
        .filter(m => m.type === 'OUT' && batchById.get(m.batchId)?.quality !== '不宜存')
        .map(m => m.week);
    if (badOutWeeks.length > 0 && normalOutWeeks.length > 0
        && Math.max(...badOutWeeks) > Math.min(...normalOutWeeks)) {
        err(`不宜存批次最晚第${Math.max(...badOutWeeks)}周才轮出, 晚于到期批次最早第${Math.min(...normalOutWeeks)}周, 违反"不宜存当期先轮出"`);
    }
    return issues;
}
