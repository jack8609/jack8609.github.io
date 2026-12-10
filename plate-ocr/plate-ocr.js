"use strict";

/* =========================================================================
 * PlateOCR - 車牌校正與辨識核心模組（從 Tesseract POC 專案移植版）
 * 依賴：全域 window.cv (OpenCV.js, @techstark/opencv-js)、全域 Tesseract (Tesseract.js v5+)
 *       與先載入的全域 PlateCornerDetector
 * 用法：<script src="tesseract.min.js"></script>
 *       <script src="opencv.min.js" defer></script>
 *       <script src="plate-corner-detector/utils.js"></script>
 *       <script src="plate-corner-detector/detectors/classic-pipeline.js"></script>
 *       <script src="plate-corner-detector/detectors/contour-fallback.js"></script>
 *       <script src="plate-corner-detector/detectors/edge-scan.js"></script>
 *       <script src="plate-corner-detector/core.js"></script>
 *       <script src="plate-ocr.js" defer></script>
 *       然後呼叫 await PlateOCR.runPipeline(file[, canvases, onLog])
 * 調參：PlateOCR.CONF.xxx = ...（所有參數集中在此，不要在函式內寫魔法數字）
 * ========================================================================= */
const PlateOCR = (() => {

  /* CONF 刻意放在 IIFE 內部（而非模組頂層），避免污染全域命名空間；
   * 若要調整參數，透過 PlateOCR.CONF.xxx 存取。 */
  const CONF = {
    // 1. 3D 透視與梯度校正
    gaussianBlurKernel: [5, 5],      // 高斯模糊核心大小 (w, h)
    cannyThreshold1: 50,             // Canny 邊緣偵測門檻 1
    cannyThreshold2: 150,            // Canny 邊緣偵測門檻 2
    edgeDilateKernelSize: [3, 3],    // 邊緣膨脹核心大小（用來連接斷邊，利於找輪廓）
    edgeDilateIterations: 1,         // 邊緣膨脹迭代次數
    minContourAreaRatio: 0.1,        // 舊調參名稱，映射為 classic/fallback 的最小候選面積比例
    approxPolyEpsilonRatio: 0.035,   // approxPolyDP 的 epsilon = ratio * 輪廓周長（放寬以容忍圓角/螺絲缺口）
    fallbackInsetRatio: 0.015,       // 安全兜底：找不到 4 頂點時，原圖四角向內收縮比例（調低以避免切到較靠邊緣的字元）
    cornerDetectorStrategy: 'auto',  // PlateCornerDetector 策略：edge-scan → classic → fallback
    cornerDetectorAspectRatioRange: [1.8, 3.2], // classic/fallback 車牌長寬比篩選範圍
    cornerDetectorOptions: {},       // 額外傳給 PlateCornerDetector 的進階參數
    warpWidth: 440,                  // 透視校正目標寬度
    warpHeight: 140,                 // 透視校正目標高度

    // 2. 自動曝光度與對比度調整
    claheClipLimit: 2.0,             // CLAHE 對比限制
    claheTileGridSize: [8, 8],       // CLAHE 分塊網格大小

    // 3. 形態學處理
    morphKernelShape: 'MORPH_RECT',  // 結構元素形狀 (對應 cv.MORPH_RECT)
    morphKernelSize: [3, 3],         // 結構元素大小
    morphCloseIterations: 1,         // 閉運算迭代次數

    // 4. Tesseract OCR（整條辨識，供群組切割失敗時的 fallback 使用）
    tesseractLang: 'eng',
    tesseractWhitelist: '012356789ABCDEFGHJKLMNPQRSTUVWXYZ-',  // 台灣車牌沒有 4, I, O
    tesseractPSM: '7',               // SINGLE_LINE

    // 5. 群組切割（垂直投影）與雙重白名單辨識
    groupInkDensityThresholdRatio: 0.15, // 判斷某欄是否為「空白間隙」的墨水密度門檻（相對於該欄最大墨水密度）
    groupGapMinWidthRatio: 0.04,         // 候選間隙最小寬度（相對於 warpWidth）
    groupGapDominanceRatio: 1.4,         // 最寬間隙須至少是次寬間隙的此倍數，才視為群組間隙而非字元間隙
    groupMinSideWidthRatio: 0.15,        // 切割後左右兩側最小寬度（相對於 warpWidth），太窄視為切割失敗
    groupCropPaddingRatio: 0.02,         // 裁切子圖時左右各自保留的緩衝比例
    groupProjectionRowMarginRatio: 0.18, // 垂直投影計算時，排除上下各此比例的列（避開車牌外框線/螺絲孔造成的橫貫雜訊）
    tesseractDigitWhitelist: '012356789',  // 台灣車牌沒有 4, I, O
    tesseractAlphaWhitelist: 'ABCDEFGHJKLMNPQRSTUVWXYZ',

    // 6. 字元定位切割（情境 D）：在透視校正後的圖中找出「高度相近、排成一排」的
    //    連通區塊當作字元，以此決定分組與裁切，不依賴車牌外框與垂直投影。
    //    失敗時退回原本的群組切割／整條辨識流程。
    charSegEnabled: true,
    charMinHeightRatio: 0.15,     // 字元高度下限（相對於 warpHeight）；四角框得偏大時字會變矮
    charMaxHeightRatio: 0.95,     // 字元高度上限（相對於 warpHeight）
    charMaxWidthRatio: 0.2,       // 字元寬度上限（相對於 warpWidth）
    charMinAspect: 0.5,           // 高/寬 下限；透視校正固定拉成 440×140（約 3.1:1，實際車牌約 2.4:1），字會被橫向拉寬
    charMaxAspect: 8,             // 高/寬 上限（1 這類窄字）
    charHeightTolerance: 0.25,    // 同一排字元的高度差容許比例（相對於基準字元高度）
    charCenterTolerance: 0.3,     // 同一排字元的垂直中心偏移容許比例（相對於基準字元高度）
    charMinCount: 5,              // 一排至少幾個字元（台灣車牌 5~8 碼）
    charMaxCount: 8,
    charGroupMinSize: 2,          // 每組至少幾碼
    charGroupMaxSize: 4,          // 每組最多幾碼
    charGapDominanceRatio: 1.5,   // 最寬間隙須是次寬間隙的此倍數，才視為分組間隙
    charDotMaxHeightRatio: 0.4,   // 分隔圓點高度上限（相對於字元高度）
    charCanvasMargin: 16,         // 重繪字元時四周留白（縮放後的 px），Tesseract 需要留白
    charTargetHeight: 28,         // 重繪後縮放到的字高（px）；0 表示不縮放
    charErodeIterations: [0, 1],  // 找字元列時嘗試的侵蝕次數（切斷與邊框/黑塊的黏連）
    charOcrMode: 'line',         // 字元列辨識方式：'group' | 'line' | 'linetyped' | 'char'（見 recognizeCharacterGroups）
    charVoteHeights: [28, 22, 26, 30, 34], // 'line' 模式投票用的多種字高（px）；空陣列表示只用 charTargetHeight
    charRenderSource: 'binary',   // 送進 Tesseract 的字元圖來源：'binary'（只重繪字元）| 'gray'（灰階裁切）
    charInferMissing: true,       // 依 3 英 + 4 數格式推算漏抓的字元（見 inferMissingCharacters）
    charInferMinInkRatio: 0.5,    // 推算位置的筆畫量下限（相對於既有字元的中位數）
    groupTypeCorrection: true,    // 英數混淆校正（見 correctGroupType）
    tesseractCharPSM: '10',       // 逐字辨識用的 PSM（SINGLE_CHAR）
  };

  // ---- 0. Bootstrap：函式庫初始化 -----------------------------------------
  // opencv.min.js (@techstark/opencv-js) 的 window.cv 執行後可能是一個
  // 尚未 resolve 的 Promise，也可能是尚未 ready 的 Module 物件，
  // 兩種情況都必須等待完成後才能安全呼叫 cv.* API。
  async function ensureCvReady() {
    let m = window.cv;
    if (m instanceof Promise) {
      m = await m;
    } else if (!m.Mat) {
      await new Promise((resolve) => { m.onRuntimeInitialized = resolve; });
    }
    window.cv = m;
    return m;
  }

  // 使用 URL.createObjectURL + decode，確保拿到真實像素寬高後才交給 OpenCV。
  async function loadImageFromFile(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      if (img.decode) {
        await img.decode();
      } else {
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
        });
      }
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext('2d').drawImage(img, 0, 0);
      const mat = cv.imread(canvas);
      return { mat, width: canvas.width, height: canvas.height };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // ---- 1. 四角偵測（PlateCornerDetector 相容層，含安全兜底） -----------------
  function detectPlateCorners(srcMat, width, height) {
    const detector = window.PlateCornerDetector;
    if (!detector || typeof detector.detect !== 'function') {
      throw new Error('PlateCornerDetector 尚未載入；請先依文件順序載入 plate-corner-detector。');
    }

    let detection;
    try {
      detection = detector.detect(srcMat, {
        ...CONF.cornerDetectorOptions,
        strategy: CONF.cornerDetectorStrategy,
        aspectRatioRange: CONF.cornerDetectorAspectRatioRange,
        minAreaRatio: CONF.minContourAreaRatio,
      });
    } catch (error) {
      detection = { success: false, corners: null };
    }

    let usedFallback = !detection.success;
    let ordered = detection.corners;
    if (usedFallback) {
      const insetX = width * CONF.fallbackInsetRatio;
      const insetY = height * CONF.fallbackInsetRatio;
      ordered = [
        { x: insetX, y: insetY },
        { x: width - insetX, y: insetY },
        { x: width - insetX, y: height - insetY },
        { x: insetX, y: height - insetY },
      ];
    }

    const orderedCorners = new Float32Array([
      ordered[0].x, ordered[0].y,
      ordered[1].x, ordered[1].y,
      ordered[2].x, ordered[2].y,
      ordered[3].x, ordered[3].y,
    ]);

    const overlayMat = srcMat.clone();
    const color = usedFallback ? new cv.Scalar(255, 140, 0, 255) : new cv.Scalar(0, 255, 0, 255);
    for (let i = 0; i < 4; i++) {
      const p1 = ordered[i];
      const p2 = ordered[(i + 1) % 4];
      cv.line(overlayMat, new cv.Point(p1.x, p1.y), new cv.Point(p2.x, p2.y), color, 3);
    }

    // 保持既有 edges canvas 輸出契約；此 Mat 僅供視覺化，不參與四角判定。
    const gray = new cv.Mat();
    const blurred = new cv.Mat();
    const edges = new cv.Mat();
    try {
      cv.cvtColor(srcMat, gray, cv.COLOR_RGBA2GRAY);
      cv.GaussianBlur(
        gray, blurred,
        new cv.Size(CONF.gaussianBlurKernel[0], CONF.gaussianBlurKernel[1]),
        0
      );
      cv.Canny(blurred, edges, CONF.cannyThreshold1, CONF.cannyThreshold2);
    } finally {
      gray.delete();
      blurred.delete();
    }

    return { orderedCorners, overlayMat, edgesMat: edges, usedFallback };
  }

  // ---- 2. 透視變換 ----------------------------------------------------------
  function warpPlate(srcMat, orderedCorners) {
    // 強制包裝成 Float32Array，避免 WebAssembly 記憶體對齊錯誤。
    const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, orderedCorners);
    const dstCorners = new Float32Array([
      0, 0,
      CONF.warpWidth, 0,
      CONF.warpWidth, CONF.warpHeight,
      0, CONF.warpHeight,
    ]);
    const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, dstCorners);

    const M = cv.getPerspectiveTransform(srcTri, dstTri);
    const dst = new cv.Mat();
    cv.warpPerspective(
      srcMat, dst, M,
      new cv.Size(CONF.warpWidth, CONF.warpHeight),
      cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar()
    );

    srcTri.delete();
    dstTri.delete();
    M.delete();
    return dst;
  }

  // ---- 3. 自動曝光 / 對比強化 (CLAHE) ---------------------------------------
  function enhanceContrast(mat) {
    const gray = new cv.Mat();
    if (mat.channels() === 1) {
      mat.copyTo(gray);
    } else {
      cv.cvtColor(mat, gray, cv.COLOR_RGBA2GRAY);
    }

    const clahe = new cv.CLAHE(
      CONF.claheClipLimit,
      new cv.Size(CONF.claheTileGridSize[0], CONF.claheTileGridSize[1])
    );
    const dst = new cv.Mat();
    clahe.apply(gray, dst);

    gray.delete();
    clahe.delete();
    return dst;
  }

  // ---- 4. 大津二值化 + 自動極性反轉（確保白底黑字） --------------------------
  function binarizeOtsuInverted(mat) {
    const dst = new cv.Mat();
    cv.threshold(mat, dst, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);

    // 取四角落像素平均亮度判斷背景極性，偏暗才反轉，避免固定假設造成誤判。
    const w = dst.cols, h = dst.rows;
    const margin = Math.max(2, Math.round(Math.min(w, h) * 0.05));
    const corners = [
      dst.ucharPtr(margin, margin)[0],
      dst.ucharPtr(margin, w - margin)[0],
      dst.ucharPtr(h - margin, margin)[0],
      dst.ucharPtr(h - margin, w - margin)[0],
    ];
    const avgCorner = corners.reduce((a, b) => a + b, 0) / corners.length;
    if (avgCorner < 60) {  // 原始128 強制手動改為 60, 未來需要最佳化這段演算法
      cv.bitwise_not(dst, dst);
    }
    return dst;
  }

  // ---- 5. 形態學閉運算（黏合斷筆畫） -----------------------------------------
  function morphologyClose(mat) {
    const kernel = cv.getStructuringElement(
      cv[CONF.morphKernelShape],
      new cv.Size(CONF.morphKernelSize[0], CONF.morphKernelSize[1])
    );
    const dst = new cv.Mat();
    cv.morphologyEx(mat, dst, cv.MORPH_CLOSE, kernel, new cv.Point(-1, -1), CONF.morphCloseIterations);
    kernel.delete();
    return dst;
  }

  // ---- 6. 群組切割（垂直投影，找數字/英文群組間的空白間隙） -------------------
  // 輸入 morphologyClose 產出的最終二值化長條圖（白底黑字，單通道）。
  function splitPlateGroups(mat) {
    const w = mat.cols, h = mat.rows;
    const data = mat.data; // 單通道連續記憶體，逐列 y*w+x 存取

    // 只取圖片中段列數做投影，避開車牌外框線/螺絲孔（橫貫整張圖的雜訊，
    // 會讓每一欄都有墨水而抓不到真正的字元間隙）。
    const rowMargin = Math.round(h * CONF.groupProjectionRowMarginRatio);
    const rowStart = Math.min(rowMargin, Math.floor(h / 2) - 1);
    const rowEnd = Math.max(h - rowMargin, rowStart + 1);

    // 逐欄計算墨水密度（255 - 像素值 的加總；文字筆畫越多，值越大）
    const inkPerCol = new Float64Array(w);
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let y = rowStart; y < rowEnd; y++) {
        sum += 255 - data[y * w + x];
      }
      inkPerCol[x] = sum;
    }
    const maxInk = Math.max(...inkPerCol) || 1;
    const threshold = maxInk * CONF.groupInkDensityThresholdRatio;

    // 找出所有連續「低於門檻」的間隙區段 [start, end)
    const gaps = [];
    let gapStart = -1;
    for (let x = 0; x < w; x++) {
      const isGap = inkPerCol[x] < threshold;
      if (isGap && gapStart === -1) {
        gapStart = x;
      } else if (!isGap && gapStart !== -1) {
        gaps.push({ start: gapStart, end: x, width: x - gapStart });
        gapStart = -1;
      }
    }
    if (gapStart !== -1) gaps.push({ start: gapStart, end: w, width: w - gapStart });

    // 排除貼齊左右邊緣的間隙（那是留白邊界，不是群組間隙）
    const innerGaps = gaps.filter(g => g.start > 0 && g.end < w);
    innerGaps.sort((a, b) => b.width - a.width);

    const overlayMat = new cv.Mat();
    cv.cvtColor(mat, overlayMat, cv.COLOR_GRAY2RGBA);
    // 標示實際參與投影計算的列範圍（藍色橫線示意），方便除錯。
    cv.line(overlayMat, new cv.Point(0, rowStart), new cv.Point(w, rowStart), new cv.Scalar(0, 128, 255, 255), 1);
    cv.line(overlayMat, new cv.Point(0, rowEnd), new cv.Point(w, rowEnd), new cv.Scalar(0, 128, 255, 255), 1);

    const minGapWidth = w * CONF.groupGapMinWidthRatio;
    const widest = innerGaps[0];
    const secondWidest = innerGaps[1];

    let success = false;
    let reason = '';
    if (!widest) {
      reason = '找不到任何內部間隙';
    } else if (widest.width < minGapWidth) {
      reason = `最寬間隙寬度不足（${widest.width}px < ${minGapWidth.toFixed(1)}px）`;
    } else if (secondWidest && widest.width < secondWidest.width * CONF.groupGapDominanceRatio) {
      reason = '最寬間隙未明顯優於次寬間隙，可能只是字元間隙';
    } else {
      success = true;
    }

    let leftMat = null, rightMat = null, splitCol = -1;
    if (success) {
      splitCol = Math.round((widest.start + widest.end) / 2);
      const pad = Math.round(w * CONF.groupCropPaddingRatio);
      const leftEnd = Math.min(widest.start + pad, w);
      const rightStart = Math.max(widest.end - pad, 0);
      const minSideWidth = w * CONF.groupMinSideWidthRatio;

      if (leftEnd < minSideWidth || (w - rightStart) < minSideWidth) {
        success = false;
        reason = '切割後其中一側寬度過窄，判定不可靠';
      } else {
        leftMat = mat.roi(new cv.Rect(0, 0, leftEnd, h)).clone();
        rightMat = mat.roi(new cv.Rect(rightStart, 0, w - rightStart, h)).clone();
        cv.line(overlayMat, new cv.Point(splitCol, 0), new cv.Point(splitCol, h), new cv.Scalar(0, 255, 0, 255), 2);
        cv.rectangle(overlayMat, new cv.Point(0, 0), new cv.Point(leftEnd, h), new cv.Scalar(0, 255, 0, 255), 2);
        cv.rectangle(overlayMat, new cv.Point(rightStart, 0), new cv.Point(w, h), new cv.Scalar(0, 255, 0, 255), 2);
      }
    }

    if (!success) {
      // 視覺化所有候選間隙（橘色），方便除錯為何判定失敗
      for (const g of innerGaps.slice(0, 5)) {
        cv.rectangle(overlayMat, new cv.Point(g.start, 0), new cv.Point(g.end, h), new cv.Scalar(255, 140, 0, 255), 1);
      }
    }

    return { success, leftMat, rightMat, splitCol, overlayMat, reason };
  }

  // ---- 7. Tesseract 通用文字辨識（共用單一 worker，建立/銷毀交由呼叫端負責） ----
  async function recognizeText(worker, mat, whitelist, psm) {
    const canvas = document.createElement('canvas');
    cv.imshow(canvas, mat);

    await worker.setParameters({
      tessedit_char_whitelist: whitelist,
      tessedit_pageseg_mode: psm,
    });
    const { data } = await worker.recognize(canvas);
    return {
      text: (data && data.text) ? data.text : '',
      confidence: (data && typeof data.confidence === 'number') ? data.confidence : 0,
    };
  }

  // ---- 7a. 整條車牌辨識（完整白名單，供群組切割失敗時的 fallback 使用） --------
  async function recognizePlate(worker, mat) {
    const { text } = await recognizeText(worker, mat, CONF.tesseractWhitelist, CONF.tesseractPSM);
    return text;
  }

  // ---- 7b. 子圖分類辨識：各自套用數字/英文專屬白名單，信心較高者即為判定類型 ----
  async function classifyAndRecognizeGroup(worker, mat) {
    const digitResult = await recognizeText(worker, mat, CONF.tesseractDigitWhitelist, CONF.tesseractPSM);
    const alphaResult = await recognizeText(worker, mat, CONF.tesseractAlphaWhitelist, CONF.tesseractPSM);

    if (digitResult.confidence >= alphaResult.confidence) {
      return { type: 'digit', text: digitResult.text, confidence: digitResult.confidence };
    }
    return { type: 'alpha', text: alphaResult.text, confidence: alphaResult.confidence };
  }

  // ---- 8. 台灣車牌後處理：正規化清洗 + 連字號/英數智慧分群切割（fallback 專用） ---
  function postProcessPlateText(rawText) {
    const upper = (rawText || '').toUpperCase();
    const cleaned = upper.replace(/[^A-Z0-9-]/g, '');

    let left = '', right = '', mode = '';
    if (cleaned.includes('-')) {
      const parts = cleaned.split('-').filter(Boolean);
      left = parts[0] || '';
      right = parts[1] || '';
      mode = '情境 A：保留連字號切割';
    } else {
      const tokens = cleaned.match(/[A-Z]+|[0-9]+/g) || [];
      let alpha = '', digit = '', firstType = null;
      for (const tok of tokens) {
        if (/^[A-Z]+$/.test(tok)) {
          alpha += tok;
          firstType = firstType || 'A';
        } else {
          digit += tok;
          firstType = firstType || 'D';
        }
      }
      if (firstType === 'D') { left = digit; right = alpha; }
      else { left = alpha; right = digit; }
      mode = '情境 B：連字號消失，英數智慧分群切割';
    }
    return { cleaned, left, right, mode };
  }

  // ---- 8a. 字元列選取（純函式，不依賴 OpenCV，可單獨測試） ----------------------
  // boxes: [{ x, y, w, h, area, label }]，imgW/imgH 為圖片尺寸。
  // 回傳 { chars, splitIndex, separator, charHeight } 或 null（找不到可信的字元列）。
  //   chars：依 x 排序的字元外框；splitIndex：左組字元數；
  //   separator：'dot'（分隔圓點）| 'gap'（明顯最寬間隙）| 'format'（依台灣車牌格式推定）
  function selectCharacterRow(boxes, imgW, imgH, conf = CONF, diag = {}) {
    diag.boxes = boxes.length;
    const candidates = boxes.filter((b) => {
      const aspect = b.h / Math.max(1, b.w);
      return b.h >= imgH * conf.charMinHeightRatio
        && b.h <= imgH * conf.charMaxHeightRatio
        && b.w <= imgW * conf.charMaxWidthRatio
        && aspect >= conf.charMinAspect
        && aspect <= conf.charMaxAspect;
    });
    diag.candidates = candidates.length;
    if (candidates.length < conf.charMinCount) { diag.reason = 'too-few-candidates'; return null; }

    // 以每個候選當基準，找出與它高度相近、垂直中心對齊的一群，取最大的一群
    const sameRow = (anchorH, anchorCy) => (b) =>
      Math.abs(b.h - anchorH) <= anchorH * conf.charHeightTolerance
      && Math.abs((b.y + b.h / 2) - anchorCy) <= anchorH * conf.charCenterTolerance;
    let best = null;
    for (const anchor of candidates) {
      const row = candidates.filter(sameRow(anchor.h, anchor.y + anchor.h / 2));
      const area = row.reduce((sum, b) => sum + b.area, 0);
      if (!best || row.length > best.row.length || (row.length === best.row.length && area > best.area)) {
        best = { row, area };
      }
    }
    // 以整排的中位數高度與中心再篩一次，避免基準字元本身偏高/偏低
    const median = (values) => {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    const charHeight = median(best.row.map((b) => b.h));
    const rowCenter = median(best.row.map((b) => b.y + b.h / 2));
    const chars = candidates
      .filter(sameRow(charHeight, rowCenter))
      .sort((a, b) => a.x - b.x);
    diag.rowSize = chars.length;
    if (chars.length < conf.charMinCount || chars.length > conf.charMaxCount) { diag.reason = 'row-size'; return null; }

    // 可行的分組位置：兩組各 charGroupMinSize~charGroupMaxSize 碼
    const validSplits = [];
    for (let k = conf.charGroupMinSize; k <= chars.length - conf.charGroupMinSize; k++) {
      if (k <= conf.charGroupMaxSize && chars.length - k <= conf.charGroupMaxSize) validSplits.push(k);
    }
    if (!validSplits.length) { diag.reason = 'no-valid-split'; return null; }
    const gapAt = (k) => chars[k].x - (chars[k - 1].x + chars[k - 1].w);

    // 1) 分隔圓點：小區塊、垂直位置在字元列中段、水平位置落在兩字之間
    const dots = boxes.filter((b) =>
      b.h <= charHeight * conf.charDotMaxHeightRatio
      && b.w <= charHeight * conf.charDotMaxHeightRatio * 1.5
      && Math.abs((b.y + b.h / 2) - rowCenter) <= charHeight * 0.25);
    for (const k of validSplits) {
      const left = chars[k - 1].x + chars[k - 1].w;
      const right = chars[k].x;
      if (dots.some((d) => d.x >= left - 1 && d.x + d.w <= right + 1)) {
        return { chars, splitIndex: k, separator: 'dot', charHeight };
      }
    }

    // 2) 明顯最寬的間隙
    const gaps = validSplits.map((k) => ({ k, gap: gapAt(k) })).sort((a, b) => b.gap - a.gap);
    const allGaps = [];
    for (let k = 1; k < chars.length; k++) allGaps.push(gapAt(k));
    allGaps.sort((a, b) => b - a);
    if (gaps[0].gap > 0 && gaps[0].gap === allGaps[0] && gaps[0].gap >= (allGaps[1] || 0) * conf.charGapDominanceRatio) {
      return { chars, splitIndex: gaps[0].k, separator: 'gap', charHeight };
    }

    // 3) 依台灣車牌最常見格式推定：7 碼為 3-4（ABC-1234），其餘取可行位置中最寬的間隙
    const formatSplit = chars.length === 7 && validSplits.includes(3) ? 3 : gaps[0].k;
    return { chars, splitIndex: formatSplit, separator: 'format', charHeight };
  }

  // ---- 8a-2. 依台灣新式車牌格式（3 英 + 4 數）推算漏抓的字元位置（純函式） -----------
  // 只回傳「候選位置」，是否採用由呼叫端檢查該位置的筆畫量決定，
  // 避免把真正的舊式 6 碼車牌（左側是空白車牌）誤補一個字。
  function inferMissingCharacters(row, imgW) {
    const { chars, splitIndex, charHeight } = row;
    const leftN = splitIndex;
    const rightN = chars.length - splitIndex;
    const median = (values) => {
      const sorted = [...values].sort((x, y) => x - y);
      return sorted[Math.floor(sorted.length / 2)];
    };
    const pitches = [];
    for (let i = 1; i < chars.length; i++) {
      if (i !== splitIndex) pitches.push(chars[i].x - chars[i - 1].x);
    }
    if (!pitches.length) return [];
    const pitch = median(pitches);
    const w = median(chars.map((c) => c.w));
    const y = median(chars.map((c) => c.y));
    const proposals = [];
    if (leftN === 2 && rightN === 4) {
      proposals.push({ x: Math.round(chars[0].x - pitch), side: 'left' });
    } else if (leftN === 3 && (rightN === 2 || rightN === 3)) {
      const last = chars[chars.length - 1];
      for (let k = 1; k <= 4 - rightN; k++) proposals.push({ x: Math.round(last.x + pitch * k), side: 'right' });
    }
    return proposals
      .filter((p) => p.x >= 0 && p.x + w <= imgW)
      .map((p) => ({ ...p, y, w, h: Math.round(charHeight), inferred: true }));
  }

  // ---- 8a-3. 英數混淆校正（純函式）：依每組多數字元判斷該組是英文或數字，
  //      再把混進來的另一類字元換成形狀相近的字。台灣車牌沒有 I、O、4。
  const DIGIT_LOOKALIKE = { Z: '2', S: '5', B: '8', D: '0', Q: '0', O: '0', G: '6', T: '7', I: '1', L: '1', J: '1' };
  const ALPHA_LOOKALIKE = { 8: 'B', 5: 'S', 2: 'Z', 0: 'D', 6: 'G', 7: 'T' };
  function correctGroupType(text) {
    const letters = (text.match(/[A-Z]/g) || []).length;
    const digits = (text.match(/[0-9]/g) || []).length;
    if (letters === digits) return text;
    const map = digits > letters ? DIGIT_LOOKALIKE : ALPHA_LOOKALIKE;
    return [...text].map((c) => map[c] || c).join('');
  }

  // ---- 8b. 字元定位：連通區塊分析 ------------------------------------------------
  // 黑白兩種極性 × 是否先輕微侵蝕（切斷字元與車牌邊框/背景黑塊的細小黏連）都試，
  // 取能找到字元列、且字元數最多的一組。回傳的 bin 為未侵蝕的二值圖（白字黑底），供重繪使用。
  function findCharacterRow(grayMat, attempts = []) {
    const w = grayMat.cols, h = grayMat.rows;
    let best = null;
    for (const inverted of [false, true]) {
      // 字元必須是白色前景才能做連通區塊：深色字淺色底 → THRESH_BINARY_INV
      const bin = new cv.Mat();
      cv.threshold(grayMat, bin, 0, 255,
        (inverted ? cv.THRESH_BINARY : cv.THRESH_BINARY_INV) + cv.THRESH_OTSU);
      let keepBin = false;
      for (const erodeIterations of CONF.charErodeIterations) {
        let work = bin;
        if (erodeIterations > 0) {
          work = new cv.Mat();
          const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
          cv.erode(bin, work, kernel, new cv.Point(-1, -1), erodeIterations);
          kernel.delete();
        }
        const labels = new cv.Mat();
        const stats = new cv.Mat();
        const centroids = new cv.Mat();
        const count = cv.connectedComponentsWithStats(work, labels, stats, centroids, 8, cv.CV_32S);
        const boxes = [];
        for (let i = 1; i < count; i++) {
          boxes.push({
            label: i,
            x: stats.intAt(i, cv.CC_STAT_LEFT),
            y: stats.intAt(i, cv.CC_STAT_TOP),
            w: stats.intAt(i, cv.CC_STAT_WIDTH),
            h: stats.intAt(i, cv.CC_STAT_HEIGHT),
            area: stats.intAt(i, cv.CC_STAT_AREA),
          });
        }
        labels.delete(); stats.delete(); centroids.delete();
        if (work !== bin) work.delete();

        const diag = { inverted, erodeIterations };
        const row = selectCharacterRow(boxes, w, h, CONF, diag);
        attempts.push(diag);
        // 優先：字元數多；其次字元總面積大（真正的字通常較飽滿）；同分時保留較早（未侵蝕）的結果
        const score = row ? row.chars.length * 1e7 + row.chars.reduce((sum, b) => sum + b.area, 0) : -1;
        if (row && (!best || score > best.score)) {
          if (best && best.bin !== bin) best.bin.delete();
          best = { row, bin, inverted, erodeIterations, score };
          keepBin = true;
        }
      }
      if (!keepBin || best.bin !== bin) bin.delete();
    }
    return best;
  }

  // 把指定字元外框內的二值像素（白字）重繪成白底黑字，四周留白，並縮放到固定字高。
  // 以外框取像素（而非連通區塊標籤），字元被侵蝕切斷的筆畫也能保留。
  // CONF.charRenderSource === 'gray' 時改從對比強化後的灰階圖裁出字元列範圍（不重繪成黑白），
  // 交給 Tesseract 自行二值化；inverted 為 true 時先反相成深色字淺色底。
  function renderCharacters(binMat, chars, expand, charHeight, gray = null, targetHeight = CONF.charTargetHeight) {
    const scale = targetHeight > 0 ? targetHeight / charHeight : 1;
    const margin = Math.round(CONF.charCanvasMargin / scale);
    const W = binMat.cols, H = binMat.rows;
    const boxes = chars.map((b) => ({
      x0: Math.max(0, b.x - expand), y0: Math.max(0, b.y - expand),
      x1: Math.min(W, b.x + b.w + expand), y1: Math.min(H, b.y + b.h + expand),
    }));
    const x0 = Math.min(...boxes.map((b) => b.x0));
    const y0 = Math.min(...boxes.map((b) => b.y0));
    const x1 = Math.max(...boxes.map((b) => b.x1));
    const y1 = Math.max(...boxes.map((b) => b.y1));
    const outW = x1 - x0 + margin * 2;
    const outH = y1 - y0 + margin * 2;
    const out = new cv.Mat(outH, outW, cv.CV_8UC1, new cv.Scalar(255));
    const src = binMat.data;
    const dst = out.data;
    if (CONF.charRenderSource === 'gray' && gray) {
      const g = gray.mat.data;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const v = g[y * W + x];
          dst[(y - y0 + margin) * outW + (x - x0 + margin)] = gray.inverted ? 255 - v : v;
        }
      }
    } else for (const b of boxes) {
      for (let y = b.y0; y < b.y1; y++) {
        for (let x = b.x0; x < b.x1; x++) {
          if (src[y * W + x]) dst[(y - y0 + margin) * outW + (x - x0 + margin)] = 0;
        }
      }
    }
    if (scale === 1) return out;
    const resized = new cv.Mat();
    cv.resize(out, resized, new cv.Size(Math.max(1, Math.round(outW * scale)), Math.max(1, Math.round(outH * scale))), 0, 0,
      scale < 1 ? cv.INTER_AREA : cv.INTER_LINEAR);
    out.delete();
    return resized;
  }

  // 依 CONF.charOcrMode 辨識字元列，回傳 { left, right, rawText, mode }
  //   'group'：左右兩組各自以數字/英文白名單辨識，取信心較高者
  //   'line' ：整排字元當一行辨識（完整白名單），字數正確時依已知分組位置切開；否則退回 'group'
  //   'char' ：逐字辨識（PSM 10），每組以兩種白名單的總信心決定是數字或英文
  //   'linetyped'：先 'line'，再依每組多數字元判斷類型，以該類型的專屬白名單重讀該組，字數相符才採用
  async function recognizeCharacterGroups(worker, render, row, leftMat, rightMat) {
    const clean = (text) => (text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const mode = CONF.charOcrMode;

    if (mode === 'line' || mode === 'linetyped') {
      // 以多種字高各辨識一次，字數正確的結果逐位投票（同票時取較早的字高），降低偶發誤讀
      const whitelist = CONF.tesseractDigitWhitelist + CONF.tesseractAlphaWhitelist;
      const heights = CONF.charVoteHeights && CONF.charVoteHeights.length ? CONF.charVoteHeights : [CONF.charTargetHeight];
      const reads = [];
      const raws = [];
      for (const height of heights) {
        const lineMat = render(row.chars, height);
        try {
          const { text } = await recognizeText(worker, lineMat, whitelist, CONF.tesseractPSM);
          raws.push(text.trim());
          const chars = clean(text);
          if (chars.length === row.chars.length) reads.push(chars);
        } finally {
          lineMat.delete();
        }
      }
      let lineResult = null;
      if (reads.length) {
        let voted = '';
        for (let i = 0; i < row.chars.length; i++) {
          const counts = new Map();
          for (const r of reads) counts.set(r[i], (counts.get(r[i]) || 0) + 1);
          let bestChar = reads[0][i];
          for (const [c, n] of counts) if (n > counts.get(bestChar)) bestChar = c;
          voted += bestChar;
        }
        lineResult = {
          left: voted.slice(0, row.splitIndex), right: voted.slice(row.splitIndex),
          rawText: raws.join(' | '), mode: reads.length > 1 ? `line×${reads.length}` : 'line',
        };
      }
      if (lineResult && mode === 'linetyped') {
        const groups = [row.chars.slice(0, row.splitIndex), row.chars.slice(row.splitIndex)];
        const texts = [lineResult.left, lineResult.right];
        for (let i = 0; i < 2; i++) {
          const letters = (texts[i].match(/[A-Z]/g) || []).length;
          const digits = texts[i].length - letters;
          if (letters === digits) continue;
          const whitelist = digits > letters ? CONF.tesseractDigitWhitelist : CONF.tesseractAlphaWhitelist;
          const groupMat = render(groups[i]);
          try {
            const { text } = await recognizeText(worker, groupMat, whitelist, CONF.tesseractPSM);
            const typed = clean(text);
            if (typed.length === groups[i].length) texts[i] = typed;
          } finally {
            groupMat.delete();
          }
        }
        return { left: texts[0], right: texts[1], rawText: lineResult.rawText, mode: 'linetyped' };
      }
      if (lineResult) return lineResult;
    }

    if (mode === 'char') {
      const groups = [row.chars.slice(0, row.splitIndex), row.chars.slice(row.splitIndex)];
      const out = [];
      for (const group of groups) {
        const results = { digit: { text: '', conf: 0 }, alpha: { text: '', conf: 0 } };
        for (const b of group) {
          const charMat = render([b]);
          try {
            for (const [type, whitelist] of [['digit', CONF.tesseractDigitWhitelist], ['alpha', CONF.tesseractAlphaWhitelist]]) {
              const r = await recognizeText(worker, charMat, whitelist, CONF.tesseractCharPSM);
              const c = clean(r.text).slice(0, 1);
              results[type].text += c || '?';
              results[type].conf += r.confidence;
            }
          } finally {
            charMat.delete();
          }
        }
        out.push(results.digit.conf >= results.alpha.conf ? results.digit.text : results.alpha.text);
      }
      return { left: out[0].replace(/\?/g, ''), right: out[1].replace(/\?/g, ''), rawText: `${out[0]}-${out[1]}`, mode: 'char' };
    }

    const leftGroup = await classifyAndRecognizeGroup(worker, leftMat);
    const rightGroup = await classifyAndRecognizeGroup(worker, rightMat);
    return {
      left: clean(leftGroup.text),
      right: clean(rightGroup.text),
      rawText: `${leftGroup.text}-${rightGroup.text}`,
      mode: mode === 'group' ? 'group' : `${mode}→group`,
    };
  }

  // 情境 D：字元定位切割。成功回傳 { left, right, rawText, ... }，失敗回傳 null。
  async function recognizeByCharacters(worker, grayMat, canvases, onLog, attempts = []) {
    const found = findCharacterRow(grayMat, attempts);
    if (!found) return null;
    const { row, bin, inverted, erodeIterations } = found;
    let leftMat = null, rightMat = null;
    try {
      if (CONF.charInferMissing) {
        // 推算位置的筆畫量須達既有字元中位數的一定比例，才視為漏抓的字
        const ink = (b) => {
          let count = 0;
          const W = bin.cols, data = bin.data;
          for (let y = b.y; y < Math.min(bin.rows, b.y + b.h); y++) {
            for (let x = b.x; x < b.x + b.w; x++) if (data[y * W + x]) count++;
          }
          return count / Math.max(1, b.w * b.h);
        };
        const fills = row.chars.map(ink).sort((x, y) => x - y);
        const medianFill = fills[Math.floor(fills.length / 2)];
        const added = inferMissingCharacters(row, bin.cols)
          .filter((p) => ink(p) >= medianFill * CONF.charInferMinInkRatio);
        if (added.length) {
          const leftAdded = added.filter((p) => p.side === 'left').length;
          row.chars = [...row.chars, ...added].sort((x, y) => x.x - y.x);
          row.splitIndex += leftAdded;
          row.inferred = added.length;
        }
      }
      const leftChars = row.chars.slice(0, row.splitIndex);
      const rightChars = row.chars.slice(row.splitIndex);
      const render = (chars, height) => renderCharacters(bin, chars, erodeIterations, row.charHeight, { mat: grayMat, inverted }, height);
      leftMat = render(leftChars);
      rightMat = render(rightChars);

      if (canvases.split) {
        const overlay = new cv.Mat();
        cv.cvtColor(bin, overlay, cv.COLOR_GRAY2RGBA);
        for (const [group, color] of [[leftChars, [0, 200, 0, 255]], [rightChars, [0, 128, 255, 255]]]) {
          for (const b of group) {
            cv.rectangle(overlay, new cv.Point(b.x, b.y), new cv.Point(b.x + b.w, b.y + b.h), new cv.Scalar(...color), 2);
          }
        }
        cv.imshow(canvases.split, overlay);
        overlay.delete();
      }
      if (canvases.leftGroup) cv.imshow(canvases.leftGroup, leftMat);
      if (canvases.rightGroup) cv.imshow(canvases.rightGroup, rightMat);

      onLog(`字元定位：${row.chars.length} 碼（${leftChars.length}-${rightChars.length}，分隔依據：${row.separator}${inverted ? '，反轉極性' : ''}）`);
      const texts = await recognizeCharacterGroups(worker, render, row, leftMat, rightMat);
      const cleanedLeft = CONF.groupTypeCorrection ? correctGroupType(texts.left) : texts.left;
      const cleanedRight = CONF.groupTypeCorrection ? correctGroupType(texts.right) : texts.right;
      return {
        ocrMode: texts.mode,
        rawText: texts.rawText,
        cleaned: `${cleanedLeft}-${cleanedRight}`,
        left: cleanedLeft,
        right: cleanedRight,
        mode: '情境 D：字元定位切割 + 專屬白名單雙重辨識',
        charSeg: { count: row.chars.length, split: row.splitIndex, separator: row.separator, inverted, erodeIterations, ocrMode: texts.mode, inferred: row.inferred || 0 },
      };
    } finally {
      bin.delete();
      if (leftMat) leftMat.delete();
      if (rightMat) rightMat.delete();
    }
  }

  // ---- 9. 完整流程串接 -------------------------------------------------------
  // canvases 皆為選填：若某階段的 canvas 未提供，就跳過該階段的畫面顯示，
  // 方便只取用需要的部分（例如僅需最終辨識結果，完全不傳 canvases）。
  async function runPipeline(file, canvases = {}, onLog = () => {}) {
    await ensureCvReady();

    onLog('讀取圖片中...');
    const { mat: srcMat, width, height } = await loadImageFromFile(file);

    let warped, enhanced, binary, morphed, leftMat, rightMat, splitOverlay;
    let charSegFailure = null;
    const worker = await Tesseract.createWorker(CONF.tesseractLang);
    try {
      onLog('偵測車牌四角頂點...');
      const { orderedCorners, overlayMat, edgesMat, usedFallback } =
        detectPlateCorners(srcMat, width, height);
      if (usedFallback) {
        onLog('⚠️ 未偵測到有效 4 頂點，已切換為固定比例內縮兜底邏輯');
      }
      try {
        if (canvases.corners) cv.imshow(canvases.corners, overlayMat);
        if (canvases.edges) cv.imshow(canvases.edges, edgesMat);
      } finally {
        overlayMat.delete();
        edgesMat.delete();
      }

      onLog('執行透視校正 (Warp Perspective)...');
      warped = warpPlate(srcMat, orderedCorners);
      if (canvases.warp) cv.imshow(canvases.warp, warped);

      onLog('CLAHE 對比強化...');
      enhanced = enhanceContrast(warped);
      if (canvases.enhance) cv.imshow(canvases.enhance, enhanced);

      onLog('Otsu 二值化與極性反轉...');
      binary = binarizeOtsuInverted(enhanced);
      if (canvases.binary) cv.imshow(canvases.binary, binary);

      onLog('形態學閉運算...');
      morphed = morphologyClose(binary);
      if (canvases.morph) cv.imshow(canvases.morph, morphed);

      if (CONF.charSegEnabled) {
        onLog('字元定位切割...');
        const attempts = [];
        const charResult = await recognizeByCharacters(worker, enhanced, canvases, onLog, attempts);
        if (charResult) return { usedFallback, ...charResult };
        charSegFailure = attempts;
        onLog('找不到可信的字元列，改用垂直投影群組切割');
      }

      onLog('垂直投影群組切割...');
      const splitResult = splitPlateGroups(morphed);
      leftMat = splitResult.leftMat;
      rightMat = splitResult.rightMat;
      splitOverlay = splitResult.overlayMat;
      if (canvases.split) cv.imshow(canvases.split, splitOverlay);

      let rawText = '', result = null;
      if (splitResult.success) {
        onLog('切割成功，對左右子圖分別以數字/英文專屬白名單辨識...');
        // 注意：兩側必須「依序」呼叫，不可用 Promise.all 平行執行——
        // 兩者共用同一個 Tesseract worker，worker.setParameters() 是全域狀態，
        // 平行呼叫會讓兩側的白名單設定互相搶跑、造成辨識結果錯亂。
        const leftGroup = await classifyAndRecognizeGroup(worker, leftMat);
        const rightGroup = await classifyAndRecognizeGroup(worker, rightMat);
        if (canvases.leftGroup) cv.imshow(canvases.leftGroup, leftMat);
        if (canvases.rightGroup) cv.imshow(canvases.rightGroup, rightMat);

        if (leftGroup.type !== rightGroup.type) {
          const cleanedLeft = leftGroup.text.toUpperCase().replace(/[^A-Z0-9]/g, '');
          const cleanedRight = rightGroup.text.toUpperCase().replace(/[^A-Z0-9]/g, '');
          rawText = `${leftGroup.text}-${rightGroup.text}`;
          result = {
            cleaned: `${cleanedLeft}-${cleanedRight}`,
            left: cleanedLeft,
            right: cleanedRight,
            mode: '情境 C：垂直投影群組切割 + 專屬白名單雙重辨識',
          };
        } else {
          onLog(`⚠️ 左右子圖皆判定為「${leftGroup.type}」類型，切割結果不可靠，改用整條辨識 fallback`);
        }
      } else {
        onLog(`未找到可靠的群組間隙（${splitResult.reason}），改用整條辨識 fallback`);
      }

      if (!result) {
        if (canvases.leftGroup) canvases.leftGroup.getContext('2d').clearRect(0, 0, canvases.leftGroup.width, canvases.leftGroup.height);
        if (canvases.rightGroup) canvases.rightGroup.getContext('2d').clearRect(0, 0, canvases.rightGroup.width, canvases.rightGroup.height);
        onLog('執行 Tesseract OCR 辨識（整條車牌）...');
        rawText = await recognizePlate(worker, morphed);

        onLog('後處理與智慧分群切割...');
        result = postProcessPlateText(rawText);
      }

      return { rawText, usedFallback, ...result, ...(charSegFailure ? { charSegFailure } : {}) };
    } finally {
      await worker.terminate();
      srcMat.delete();
      if (warped) warped.delete();
      if (enhanced) enhanced.delete();
      if (binary) binary.delete();
      if (morphed) morphed.delete();
      if (leftMat) leftMat.delete();
      if (rightMat) rightMat.delete();
      if (splitOverlay) splitOverlay.delete();
    }
  }

  return {
    CONF,
    ensureCvReady,
    loadImageFromFile,
    detectPlateCorners,
    warpPlate,
    enhanceContrast,
    binarizeOtsuInverted,
    morphologyClose,
    splitPlateGroups,
    recognizeText,
    recognizePlate,
    classifyAndRecognizeGroup,
    postProcessPlateText,
    selectCharacterRow,
    inferMissingCharacters,
    correctGroupType,
    findCharacterRow,
    recognizeByCharacters,
    runPipeline,
  };
})();
