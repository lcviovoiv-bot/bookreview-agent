/**
 * src/viewer/index.ts —— 双栏编辑工作台（B5）对外 barrel。
 */
export { createViewerServer } from './server.ts'
export type { ViewerServer, ViewerServerOptions } from './server.ts'
export { renderWorkspaceHtml } from './render.ts'
export { visibleComments, paneBlocks, counts } from './state.ts'
export type { ViewerState, CommentFilter } from './state.ts'
export { recomputeOffsets, applyEditToBlock, shiftForEdit } from '../store/offsets.ts'
export type { OffsetComment } from '../store/offsets.ts'
