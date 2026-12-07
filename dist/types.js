"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isDueForRotation = isDueForRotation;
/** 批次是否到期(达到储存年限) */
function isDueForRotation(batch, config) {
    const limit = config.maxStorageYears[batch.variety];
    return limit !== undefined && config.year - batch.storageYear >= limit;
}
