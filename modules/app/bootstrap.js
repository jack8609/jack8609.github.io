import { initializeConfig } from './constants.js';
import { parseDashcamGps, recordAtTime } from './dashcam-gps.js';
import { initializeDatasetCollector, isCollectModeRequested } from './dataset-collector.js';
import { initializeDisclaimer } from './disclaimer.js';
import { initializeFfmpegService } from './ffmpeg-service.js';
import { initializeLogger } from './logger.js';
import { initializeOcrIntegration } from './ocr-integration.js';
import { getViolationHelper } from './state.js';
import { initializeTheme } from './theme.js';
import { initializeTimeline } from './timeline.js';
import { createSnapshotEditor } from './snapshot-editor.js';
import { initializeVideoActions } from './video-actions.js';
import { registerUtils } from './utils.js';
import { initializeViolationEditor } from './violation-editor.js';

export async function bootstrap() {
  const helper = getViolationHelper();
  initializeConfig();
  registerUtils();
  initializeLogger();
  initializeDisclaimer();
  initializeTheme();
  initializeOcrIntegration();
  initializeViolationEditor(helper.dom.violationEditorRoot);
  initializeTimeline();
  // 開發者工具：只有網址帶 ?collect=1 才啟用車牌樣本收集模式
  if (isCollectModeRequested(window.location.search)) initializeDatasetCollector();

  const { dom, modules, services } = helper;
  // 原始 .TS 內嵌的每秒 GPS（填違規日期時間用）
  services.dashcamGps = { parse: parseDashcamGps, recordAtTime };
  if ('ResizeObserver' in window && dom.rail) {
    const resizeObserver = new ResizeObserver(() => {
      services.timeline.updateSelectionBar();
    });
    resizeObserver.observe(dom.rail);
  }

  // FFmpeg 核心約 15MB，在背景載入：選檔、預覽、擷取縮圖不需要等它，
  // 只有 TS 轉封裝、剪輯、完整轉檔會等 services.ffmpeg.ready()
  await initializeFfmpegService();
  services.ffmpeg.start();

  modules.editorLite = createSnapshotEditor();
  initializeVideoActions();

  requestAnimationFrame(() => {
    services.timeline.updateSelectionBar();
  });
  requestAnimationFrame(() => services.timeline.updateSelectionBar());
}