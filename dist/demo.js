"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const scheduler_1 = require("./scheduler");
/** 中文按两格宽对齐 */
function pad(s, n) {
    let w = 0;
    for (const ch of s)
        w += ch.charCodeAt(0) > 0xff ? 2 : 1;
    return s + ' '.repeat(Math.max(0, n - w));
}
function printResult(name, result, config) {
    console.log('='.repeat(78));
    console.log(`【${name}】 ${result.message}`);
    console.log('='.repeat(78));
    if (result.tasks.length > 0) {
        console.log('\n-- 轮换任务(不宜存优先, 其余按年份) --');
        for (const t of result.tasks) {
            console.log(`  ${pad(t.batchId, 8)} ${pad(t.variety, 4)} ${t.storageYear}年 ${String(t.quantity).padStart(5)}吨  ${t.reason}`);
        }
    }
    if (!result.ok) {
        console.log('\n!! 排产失败:');
        for (const v of result.violations)
            console.log(`   - ${v}`);
        return;
    }
    const typeName = {
        OUT: '轮出', IN: '轮入', SHIFT_OUT: '腾挪出', SHIFT_IN: '腾挪入',
    };
    console.log('\n-- 全年作业计划 --');
    console.log(`  ${pad('序号', 4)} ${pad('周', 3)} ${pad('作业', 6)} ${pad('仓', 5)} ${pad('批次', 10)} ${pad('品种', 4)} ${pad('年份', 5)} ${pad('数量(吨)', 8)} 备注`);
    for (const m of result.moves) {
        console.log(`  ${pad(String(m.seq), 4)} ${pad('第' + m.week + '周', 5)} ${pad(typeName[m.type], 8)} ${pad(m.binId, 5)} ${pad(m.batchId, 10)} ${pad(m.variety, 4)} ${pad(String(m.year), 5)} ${pad(String(m.quantity), 8)} ${m.note ?? ''}`);
    }
    console.log('\n-- 在库总量(仅列有变化的周, 最低线 ' + config.minTotalStock + '吨) --');
    let prev = -1;
    for (const s of result.stockByWeek) {
        if (s.stock !== prev) {
            const mark = s.stock < config.minTotalStock ? '  << 跌破最低线!' : '';
            console.log(`  第${String(s.week).padStart(2)}周末: ${s.stock}吨${mark}`);
            prev = s.stock;
        }
    }
    const min = Math.min(...result.stockByWeek.map(s => s.stock));
    console.log(`  全年最低在库: ${min}吨 (线: ${config.minTotalStock}吨)`);
    if (result.warnings.length > 0) {
        console.log('\n-- 警告 --');
        for (const w of result.warnings)
            console.log(`   - ${w}`);
    }
    console.log('');
}
// ================= 场景一: 正常年度(含腾挪链) =================
const bins = [
    { id: 'A1', capacity: 6000 },
    { id: 'A2', capacity: 5000 },
    { id: 'B1', capacity: 3000 },
    { id: 'B2', capacity: 3000 },
    { id: 'C1', capacity: 2000 },
    { id: 'C2', capacity: 2000 }, // 空仓
];
const batches = [
    { id: 'P1', binId: 'A1', variety: '小麦', storageYear: 2021, quantity: 4800, quality: '宜存' },
    { id: 'P2', binId: 'A2', variety: '小麦', storageYear: 2023, quantity: 5000, quality: '不宜存' },
    { id: 'P3', binId: 'B1', variety: '稻谷', storageYear: 2022, quantity: 3000, quality: '宜存' },
    { id: 'P4', binId: 'B2', variety: '稻谷', storageYear: 2024, quantity: 2800, quality: '宜存' },
    { id: 'P5', binId: 'C1', variety: '玉米', storageYear: 2023, quantity: 1800, quality: '宜存' },
];
const config = {
    year: 2026,
    weeksPerYear: 52,
    minTotalStock: 13000,
    maxStorageYears: { 小麦: 4, 稻谷: 3, 玉米: 3 },
    fumigations: [
        { binId: 'A1', startWeek: 1, endWeek: 3 }, // A1 年初熏蒸, 仓位动不了
        { binId: 'B1', startWeek: 4, endWeek: 6 },
        { binId: 'C1', startWeek: 4, endWeek: 4 },
        { binId: 'B2', startWeek: 20, endWeek: 22 },
    ],
    intakeOverrides: {
        // P2 轮出后补 5200 吨新小麦 —— 比 A2 仓容还大, 只能腾挪接粮
        P2: { variety: '小麦', quantity: 5200 },
    },
};
printResult('场景一: 不宜存先出 + 腾挪接新粮', (0, scheduler_1.planRotation)(bins, batches, config), config);
// ================= 场景二: 熏蒸封死不宜存仓, 必然失败 =================
const config2 = {
    ...config,
    fumigations: [{ binId: 'A2', startWeek: 1, endWeek: 52 }], // A2 全年熏蒸
    intakeOverrides: {},
};
printResult('场景二: 不宜存批次所在仓全年熏蒸(应报排不出)', (0, scheduler_1.planRotation)(bins, batches, config2), config2);
// ================= 场景四: 贪心占错仓, 必须回溯 =================
// A 的新粮 5500 吨, 贪心会先占空仓 Z(6000); 但 B 的新粮 6000 吨也只能进 Z,
// 走投无路后回溯: A 改为腾挪链(B 从 Y 挪到 X, A 的新粮进 Y), 把 Z 留给 B。
const bins4 = [
    { id: 'X', capacity: 5000 },
    { id: 'Y', capacity: 5500 },
    { id: 'Z', capacity: 6000 }, // 空仓
];
const batches4 = [
    { id: 'PA', binId: 'X', variety: '小麦', storageYear: 2023, quantity: 5000, quality: '不宜存' },
    { id: 'PB', binId: 'Y', variety: '稻谷', storageYear: 2022, quantity: 5000, quality: '宜存' },
];
const config4 = {
    year: 2026,
    weeksPerYear: 52,
    minTotalStock: 5000,
    maxStorageYears: { 小麦: 4, 稻谷: 3 },
    fumigations: [],
    intakeOverrides: {
        PA: { variety: '小麦', quantity: 5500 }, // 放不进本仓 X
        PB: { variety: '稻谷', quantity: 6000 }, // 只放得下 Z
    },
};
printResult('场景四: 空仓不够引发回溯重排', (0, scheduler_1.planRotation)(bins4, batches4, config4), config4);
// ================= 场景三: 最低库存线抬高, 出补必须咬紧 =================
const config3 = {
    ...config,
    minTotalStock: 16000,
    intakeOverrides: {},
};
printResult('场景三: 最低线16000吨(出补间隙被压缩)', (0, scheduler_1.planRotation)(bins, batches, config3), config3);
