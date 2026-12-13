// Ctrl/Cmd+Z 是否交給編輯器的「撤銷」處理：焦點在可輸入的欄位時要保留瀏覽器原生的復原，
// Ctrl+Shift+Z（重做）與 Alt 組合也不攔截。
export function shouldHandleUndoShortcut(event) {
  if (!event || (event.key !== 'z' && event.key !== 'Z')) return false;
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return false;
  const target = event.target;
  if (!target) return true;
  if (target.isContentEditable) return false;
  const tag = String(target.tagName || '').toUpperCase();
  return tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT';
}

// 從多個標註清單中找出最後建立的一個（依建立時的遞增序號 seq），回傳 { kind, index } 或 null。
export function findLatestEdit(lists) {
  let latest = null;
  for (const [kind, items] of Object.entries(lists)) {
    (items || []).forEach((item, index) => {
      const seq = Number(item?.seq) || 0;
      if (!latest || seq > latest.seq) latest = { kind, index, seq };
    });
  }
  return latest && { kind: latest.kind, index: latest.index };
}

export function createSnapshotEditor() {
  const { services, state, utils } = window.ViolationHelper;

  // 車牌優先命名：無車牌則沿用 report 前綴；時間戳一律採本機時間
  function buildSnapshotFileName(ts, suffix) {
    const plate = utils.getPlateFromInputs();
    const prefix = plate || 'report';
    const tsStr = utils.toLocalTimestamp(new Date(ts || Date.now()));
    return suffix ? `${prefix}_${tsStr}_${suffix}.jpg` : `${prefix}_${tsStr}.jpg`;
  }


    function isIOSMobile() {
      const ua = navigator.userAgent || '';
      const iOSClassic = /iPhone|iPod/.test(ua);
      const iPadOS = (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      const iPadClassic = /iPad/.test(ua);
      return iOSClassic || iPadOS || iPadClassic;
    }

    // ================= EditorLite 主體 =================
    return (() => {
      /* ===== Module-scope Variables ===== */
      let initialized = false;
      let container = null;
      let videoEl = null;
      let snapshotURL = '';
      let snapshotTime = null;           // 擷取縮圖當下的影片時間（秒），供車牌裁切事件使用

      let staticImageContainer = null;
      let staticImage = null;
      let selectionBox = null;
      let drawingOverlay = null;

      let platePreviewArea = null;
      let plateImg = null;
      let platePositionSelect = null;
      let plateScaleInput = null;

      let generatedImagesArea = null;
      const generatedItems = []; // {id, url, ts}

      const finalCanvas = document.createElement('canvas');

      let startX = 0, startY = 0, currentX = 0, currentY = 0;
      let isDrawing = false;
      let finalCropCoords = {};
      const dragThreshold = 5;

      let drawnShapes = [];
      let currentShape = null;

      // Tools state
      let toolMode = 'shape';          // 'plate' | 'shape' | 'text' | 'mosaic'
      let lastNonPlateTool = 'shape';
      let overlayInteractive = true;

      // Text + Mosaic
      let textItems = [];              // { id, x, y, text, font, fill, stroke?, align?, baseline? }
      let mosaicItems = [];            // { id, rect:{x,y,w,h}, block }
      let isMosaicDrawing = false;
      let mosaicCurrent = null;        // {startX,startY,endX,endY, rect, block}
      let plateImageInMemory = null;
      // Text dragging state
      let isTextDragging = false;
      let dragText = null;               // 命中的文字項目（物件本身）
      let dragStartX = 0, dragStartY = 0;
      let dragOrigX = 0, dragOrigY = 0;
      const textDragThreshold = 5;       // 小於此像素視為「點一下」→ 進入編輯

      // Shape dragging / arrow endpoint editing state（方框/圓框/箭頭：整體拖曳＋箭頭端點縮放）
      let isShapeDragging = false;
      let dragShape = null;               // 命中的 drawnShapes 物件本身
      let dragShapeMode = 'body';         // 'body' | 'start' | 'end'（body=整體位移，start/end=箭頭端點）
      let shapeDragStartX = 0, shapeDragStartY = 0;
      let shapeDragOrig = null;           // 命中當下該物件的 startX/startY/endX/endY 快照
      const shapeHitTolerance = 8;        // 點擊框線/箭頭線身的容忍誤差(px)
      const shapeEndpointTolerance = 10;  // 點擊箭頭端點把手的容忍誤差(px)

      // Resize 座標重新映射：記錄「上一次」overlay 顯示尺寸，作為下次 resize 換算縮放比例的基準。
      // 0 代表尚未初始化，此時不做映射（避免用 0 當分母）。
      let lastOverlayW = 0, lastOverlayH = 0;

      // Options UI elements
      let toolSelect = null;
      let textSize = null;
      let textColor = null;
      let mosaicRange = null;
      let drawingShapeSelect = null;
      let lineThicknessInput = null;
      let rotationCheckbox = null;
      let shapeGroup = null, thickGroup = null, rotGroup = null, textGroup = null, mosaicGroup = null;

      // Text editor
      let activeTextEditor = null;
      let editingTextId = null;

      // Misc
      let keybound = false;
      let previewLayer = null;
      let overlayEventsBound = false;
      let overlayResizeObserver = null;
      let editSeq = 0;                   // 標註建立順序（撤銷時依此找出最後建立的）

      // 自動偵測的候選車牌（只是提示：DOM 疊在縮圖上，不畫進 canvas，因此不會進入最終截圖）
      let candidateLayer = null;
      let plateCandidates = [];          // { x1, y1, x2, y2, score, crop:{x,y,w,h} }，縮圖原始像素
      let hoverCandidate = null;
      let chosenCandidate = null;
      let autoPlateShapeId = null;       // 選定車牌時自動加上的紅框（重選時換掉）
      let detectStatus = null;           // 偵測進度標籤（縮圖右上角，不接收滑鼠事件）
      let detectStatusTimer = null;
      let detectSeq = 0;                 // 換縮圖時遞增，丟棄過期的偵測結果
      let candidateHintTimer = null;
      const candidateMinHit = 24;        // 太小的框點擊範圍至少放大到這麼大（顯示像素）

      /* ===== Utilities ===== */
      function isPrimaryPointer(e) { return e.isPrimary !== false; }
      function getTextSize() { return (textSize?.value | 0) || 18; }
      function getTextColor() { return textColor?.value || '#ff2d55'; }

      function setOverlayInteractive(enabled) {
        overlayInteractive = !!enabled;
        if (drawingOverlay) drawingOverlay.style.pointerEvents = overlayInteractive ? 'auto' : 'none';
      }

      // 沒有選取過車牌時預設「選取車牌」，已選取過車牌則預設「紅框」
      function applyDefaultToolForSnapshot() {
        setTool(plateImageInMemory ? 'shape' : 'plate');
      }

      function setTool(mode) {
        if (mode !== 'shape' && dragShape) {
          // 切離 shape 工具時，清除選取把手狀態，避免殘留視覺提示
          isShapeDragging = false;
          dragShape = null;
          shapeDragOrig = null;
          drawOverlayContent();
        }
        toolMode = mode;
        if (mode !== 'plate') lastNonPlateTool = mode;
        setOverlayInteractive(mode !== 'plate');
        if (toolSelect && toolSelect.value !== mode) toolSelect.value = mode;
        updateToolOptionsVisibility();
        drawingOverlay.style.cursor = (mode === 'text' && drawingOverlay)? 'text': 'crosshair';
        renderCandidates();
      }

      function updateToolOptionsVisibility() {
        const show = (el, on) => { if (el) el.style.display = on ? 'flex' : 'none'; };
        show(shapeGroup,  toolMode === 'shape');
        show(thickGroup,  toolMode === 'shape');
        show(rotGroup,    toolMode === 'shape');
        show(textGroup,   toolMode === 'text');
        show(mosaicGroup, toolMode === 'mosaic');
        if (toolMode === 'plate') {
          show(shapeGroup, false);
          show(thickGroup, false);
          show(rotGroup, false);
          show(textGroup, false);
          show(mosaicGroup, false);
        }
      }

      /* ===== Public: init / loadSnapshot / isReady ===== */
      function init(host, { videoEl: v, snapshotURL: url, time = null } = {}) {
        container = host;
        videoEl = v;
        snapshotURL = url || '';
        snapshotTime = time;
        container.innerHTML = '';

        // Grid + left pane
        const grid = document.createElement('div'); grid.className = 'editor-grid';
        const left = document.createElement('section'); left.className = 'editor-left';

        // Header buttons
        const header = document.createElement('div'); header.className = 'editor-header';
        const h3 = document.createElement('h3'); h3.textContent = '';
        const btnClearEdits = document.createElement('button');
        btnClearEdits.textContent = '清除所有編輯'; btnClearEdits.className = 'btn'; btnClearEdits.onclick = clearAllEdits;

        const btnUndo = document.createElement('button');
        btnUndo.textContent = '撤銷 (Ctrl+Z)'; btnUndo.className = 'btn'; btnUndo.onclick = undoLastShape;

        const btnGenerate = document.createElement('button');
        btnGenerate.textContent = '產生最終截圖'; btnGenerate.className = 'btn'; btnGenerate.onclick = generateReportImage;

        const toolRow = document.createElement('div'); toolRow.className = 'tool-row';
        toolRow.append(btnClearEdits, btnUndo, btnGenerate);
        header.append(h3, toolRow);
        left.appendChild(header);

        // Plate preview row
        platePreviewArea = document.createElement('div'); platePreviewArea.className = 'plate-preview';
        const plateLabel = document.createElement('span'); plateLabel.textContent = '車牌預覽：'; plateLabel.style.color = 'var(--fg)';
        plateImg = document.createElement('img'); plateImg.alt = '車牌預覽圖'; plateImg.style.display = 'none';

        const posGroup = document.createElement('div'); posGroup.className = 'row';
        const posLabel = document.createElement('label'); posLabel.textContent = '位置';
        platePositionSelect = document.createElement('select');
        ['bottomRight','topRight','bottomLeft','topLeft'].forEach(v => {
          const opt = document.createElement('option'); opt.value = v;
          opt.textContent = ({bottomRight:'右下角', topRight:'右上角', bottomLeft:'左下角', topLeft:'左上角'})[v];
          platePositionSelect.appendChild(opt);
        });

        const scaleGroup = document.createElement('div'); scaleGroup.className = 'row';
        const scaleLabel = document.createElement('label'); scaleLabel.textContent = '縮放(%)';
        plateScaleInput = document.createElement('input'); plateScaleInput.type = 'range'; plateScaleInput.min = '10'; plateScaleInput.max = '50'; plateScaleInput.value = '30';
        const scaleValue = document.createElement('span'); scaleValue.id = 'scaleValue'; scaleValue.textContent = '30%';

        plateScaleInput.addEventListener('input', () => { scaleValue.textContent = `${plateScaleInput.value}%`; drawOverlayContent(); });
        platePositionSelect.addEventListener('change', drawOverlayContent);

        posGroup.append(posLabel, platePositionSelect);
        scaleGroup.append(scaleLabel, plateScaleInput, scaleValue);
        platePreviewArea.append(plateLabel, plateImg, posGroup, scaleGroup);
        left.appendChild(platePreviewArea);

        // Stage
        const stage = document.createElement('div'); stage.className = 'editor-stage';
        staticImageContainer = document.createElement('div');
        staticImageContainer.id = 'staticImageContainer';
        staticImageContainer.style.cursor = 'crosshair';
        staticImageContainer.style.touchAction = 'none';

        staticImage = document.createElement('img');
        staticImage.id = 'staticImage';
        staticImage.alt = '靜態截圖預覽';
        staticImage.style.display = 'none';

        selectionBox = document.createElement('div'); selectionBox.id = 'selectionBox';
        drawingOverlay = document.createElement('canvas'); drawingOverlay.id = 'drawingOverlay';

        candidateLayer = document.createElement('div'); candidateLayer.id = 'plateCandidateLayer';
        detectStatus = document.createElement('div'); detectStatus.id = 'plateDetectStatus';
        detectStatus.innerHTML = '<span class="text"></span><span class="bar"><span class="fill"></span></span>';
        staticImageContainer.append(staticImage, selectionBox, drawingOverlay, candidateLayer, detectStatus);
        stage.appendChild(staticImageContainer);
        left.appendChild(stage);

        // Right pane
        const right = document.createElement('aside'); right.className = 'editor-right';
        const headerBar = document.createElement('div');
        headerBar.style.display = 'flex';
        headerBar.style.alignItems = 'center';
        headerBar.style.justifyContent = 'space-between';
        headerBar.style.gap = '8px';

        const rh3 = document.createElement('h3'); rh3.textContent = '截圖列表';

        const clearShotsBtn = document.createElement('button');
        clearShotsBtn.textContent = '全部清除'; clearShotsBtn.className = 'remove-btn';
        clearShotsBtn.style.whiteSpace = 'nowrap'; clearShotsBtn.onclick = clearAllGenerated;

        const downloadAllBtn = document.createElement('button');
        downloadAllBtn.textContent = '全部下載'; downloadAllBtn.className = 'download-btn';
        downloadAllBtn.style.whiteSpace = 'nowrap'; downloadAllBtn.onclick = downloadAllGenerated;
        if (isIOSMobile()) downloadAllBtn.style.display = 'none';

        const btnGroup = document.createElement('div'); btnGroup.style.display = 'flex'; btnGroup.style.gap = '8px';
        btnGroup.append(clearShotsBtn, downloadAllBtn);
        headerBar.append(rh3, btnGroup);

        generatedImagesArea = document.createElement('div'); generatedImagesArea.id = 'generatedImagesArea';
        right.append(headerBar, generatedImagesArea);

        // Assemble
        grid.append(left, right);
        container.appendChild(grid);

        // Build tool options (after DOM in place)
        buildDrawingOptionsIfNeeded();

        // Hotkeys: undo
        if (!keybound) {
          keybound = true;
          window.addEventListener('keydown', (e) => {
            if (!shouldHandleUndoShortcut(e)) return;
            e.preventDefault();
            undoLastShape();
          });
        }

        // Preload snapshot
        if (snapshotURL) {
          staticImage.src = snapshotURL;
          staticImage.style.display = 'block';
          setupDrawingOverlay();
          requestPlateCandidates();
        }

        rebuildGeneratedList();
        restorePlatePreviewIfAny();
        syncRightHeightWithLeft();
        disableRightPaneHeightOnMobile();
        initialized = true;
      }

      function loadSnapshot(url, { time = null } = {}) {
        if (!container) return;
        snapshotURL = url || '';
        snapshotTime = time;
        if (!staticImage) return;
        clearCandidates();
        staticImage.src = snapshotURL;
        staticImage.style.display = 'block';

        const onImgReady = () => {
          setupDrawingOverlay();
          clearAllDrawings();
          drawOverlayContent();
          restorePlatePreviewIfAny?.();
          applyDefaultToolForSnapshot();
          requestPlateCandidates();
        };

        if (staticImage.complete) onImgReady();
        else {
          staticImage.onload = () => { staticImage.onload = null; onImgReady(); };
          staticImage.onerror = () => { staticImage.onerror = null; console.error('載入快照失敗：', snapshotURL); };
        }
      }

      function isReady() { return !!initialized; }

      /* ===== Toolbar: Build Options ===== */
      function buildDrawingOptionsIfNeeded() {
        if (container.querySelector('#drawingOptionsContainer')) return;
        // Groups
        shapeGroup = document.createElement('div'); shapeGroup.className = 'row'; shapeGroup.id = 'opt-shape';
        thickGroup = document.createElement('div'); thickGroup.className = 'row'; thickGroup.id = 'opt-thick';
        rotGroup   = document.createElement('div'); rotGroup.className   = 'row'; rotGroup.id   = 'opt-rot';
        textGroup  = document.createElement('div'); textGroup.className  = 'row'; textGroup.id  = 'opt-text';
        mosaicGroup= document.createElement('div'); mosaicGroup.className= 'row'; mosaicGroup.id= 'opt-mosaic';

        // Shape
        const shapeLabel = document.createElement('label'); shapeLabel.textContent = '形狀'; shapeLabel.style.color = 'var(--fg)';
        drawingShapeSelect = document.createElement('select'); drawingShapeSelect.id = 'drawingShape';
        drawingShapeSelect.innerHTML = `<option value="rectangle">方框</option><option value="circle">圓框</option><option value="arrow">箭頭</option>`;
        shapeGroup.append(shapeLabel, drawingShapeSelect);

        // Thickness
        const thickLabel = document.createElement('label'); thickLabel.textContent = '粗細(px)'; thickLabel.style.color = 'var(--fg)';
        lineThicknessInput = document.createElement('input');
        lineThicknessInput.type = 'range'; lineThicknessInput.min = '1'; lineThicknessInput.max = '20'; lineThicknessInput.value = '5';
        const thickValue = document.createElement('span'); thickValue.id = 'thicknessValue'; thickValue.textContent = '5px'; thickValue.style.color = 'var(--fg)';
        lineThicknessInput.addEventListener('input', () => { thickValue.textContent = `${lineThicknessInput.value}px`; });
        thickGroup.append(thickLabel, lineThicknessInput, thickValue);

        // Rotation
        const rotLabel = document.createElement('label'); rotLabel.textContent = '傾斜'; rotLabel.style.color = 'var(--fg)';
        rotationCheckbox = document.createElement('input'); rotationCheckbox.type = 'checkbox'; rotationCheckbox.id = 'enableRotation';
        rotGroup.append(rotLabel, rotationCheckbox);

        // Tool selector
        const toolGroup = document.createElement('div'); toolGroup.className = 'row';
        const toolLabel = document.createElement('label'); toolLabel.textContent = '工具'; toolLabel.style.color = 'var(--fg)';
        toolSelect = document.createElement('select'); toolSelect.id = 'toolMode';
        toolSelect.innerHTML = `
          <option value="plate">選取車牌</option>
          <option value="shape">框線/箭頭</option>
          <option value="text">文字</option>
          <option value="mosaic">馬賽克</option>
        `;
        toolSelect.addEventListener('change', () => { setTool(toolSelect.value); updateToolOptionsVisibility(); });
        toolGroup.append(toolLabel, toolSelect);

        // Text options
        const textLabel = document.createElement('label'); textLabel.textContent = '文字樣式'; textLabel.style.color = 'var(--fg)';
        textSize = document.createElement('input'); textSize.type = 'number'; textSize.min = '8'; textSize.max = '96'; textSize.value = '18'; textSize.style.width = '64px';
        textColor = document.createElement('input'); textColor.type = 'color'; textColor.value = '#ff2d55';
        textGroup.append(textLabel, textSize, textColor);

        // Mosaic options
        const mosaicLabel = document.createElement('label'); mosaicLabel.textContent = '馬賽克'; mosaicLabel.style.color = 'var(--fg)';
        mosaicRange = document.createElement('input'); mosaicRange.type = 'range'; mosaicRange.min = '4'; mosaicRange.max = '48'; mosaicRange.value = '12';
        const mosaicVal = document.createElement('span'); mosaicVal.textContent = '12px'; mosaicVal.style.color = 'var(--fg)';
        mosaicRange.addEventListener('input', () => (mosaicVal.textContent = `${mosaicRange.value}px`));
        mosaicGroup.append(mosaicLabel, mosaicRange, mosaicVal);

        // Bar
        const bar = document.createElement('div');
        bar.id = 'drawingOptionsContainer';
        Object.assign(bar.style, {
          display: 'flex', background: 'var(--panel)', padding: '8px', borderRadius: '6px',
          border: '1px solid var(--border)', marginTop: '6px', gap: '10px', alignItems: 'center', flexWrap: 'wrap'
        });
        bar.append(toolGroup, shapeGroup, thickGroup, rotGroup, textGroup, mosaicGroup);

        const left = container.querySelector('.editor-left');
        left.insertBefore(bar, left.querySelector('.editor-stage'));

        applyDefaultToolForSnapshot();
        updateToolOptionsVisibility();
      }

      /* ===== Overlay Resize: 既有繪圖物件座標重新映射 =====
       * resize（桌面拖視窗寬度、手機橫直屏切換）後，drawingOverlay 的顯示尺寸改變，
       * 但 drawnShapes/mosaicItems/textItems 裡已建立的物件座標是「建立當下」的絕對像素快照，
       * 不會自動跟著新尺寸縮放。此函式在每次偵測到尺寸變化時，把三種物件的座標與尺寸類欄位
       * 都乘上新舊尺寸的比例，讓物件視覺位置與大小跟著畫布正確等比例縮放。
       *
       * 進行中、尚未確定的操作（currentShape/mosaicCurrent 尚未 push，或 isShapeDragging
       * 中的拖曳手勢）一律視為作廢：新畫的物件直接丟棄不儲存；正在拖曳既有物件時，只中斷
       * 拖曳手勢本身（不特殊處理物件座標），物件當下座標留在陣列中，隨其他物件一併正常映射。
       */
      function remapDrawingsOnResize(newW, newH) {
        // 中斷所有進行中的操作，不論等一下是否真的需要映射（尺寸不變時也不該讓過期手勢殘留）。
        isDrawing = false;
        currentShape = null;
        isMosaicDrawing = false;
        mosaicCurrent = null;
        isShapeDragging = false;
        dragShape = null;
        dragShapeMode = 'body';
        shapeDragOrig = null;

        const hasValidPrevSize = lastOverlayW > 0 && lastOverlayH > 0;
        const sizeChanged = newW !== lastOverlayW || newH !== lastOverlayH;

        if (hasValidPrevSize && sizeChanged && newW > 0 && newH > 0) {
          const scaleX = newW / lastOverlayW;
          const scaleY = newH / lastOverlayH;
          const scaleAvg = (scaleX + scaleY) / 2;

          drawnShapes.forEach((shape) => {
            shape.startX *= scaleX;
            shape.endX *= scaleX;
            shape.startY *= scaleY;
            shape.endY *= scaleY;
            shape.width *= scaleX;
            shape.height *= scaleY;
            shape.thickness = Math.max(1, shape.thickness * scaleAvg);
          });

          mosaicItems.forEach((mz) => {
            mz.rect.x *= scaleX;
            mz.rect.w *= scaleX;
            mz.rect.y *= scaleY;
            mz.rect.h *= scaleY;
            mz.block = Math.max(1, mz.block * scaleAvg); // block 是除數（drawMosaicOverlay 內 sw/block），需保底避免縮到 0
          });

          textItems.forEach((t) => {
            t.x *= scaleX;
            t.y *= scaleY;
            if (t.font) {
              t.font = t.font.replace(/(\d+)px/i, (_, px) => `${Math.max(1, Math.round(Number(px) * scaleAvg))}px`);
            }
          });
        }

        lastOverlayW = newW;
        lastOverlayH = newH;
      }

      /* ===== Overlay: Size + Events ===== */
      function setupDrawingOverlay() {
        if (staticImage.style.display === 'none') return;

        const r = staticImage.getBoundingClientRect();
        const base = staticImageContainer.getBoundingClientRect();
        drawingOverlay.width = r.width;
        drawingOverlay.height = r.height;
        drawingOverlay.style.left = `${r.left - base.left}px`;
        drawingOverlay.style.top = `${r.top - base.top}px`;
        drawingOverlay.style.touchAction = 'none';
        drawingOverlay.style.display = 'block';
        drawingOverlay.style.pointerEvents = overlayInteractive ? 'auto' : 'none';
        // 這裡是「初始化當前尺寸」而非 resize：只重設映射基準，不觸發座標映射
        // （呼叫端若接著清空繪圖陣列如 loadSnapshot，本來就不需要映射舊資料）。
        lastOverlayW = r.width;
        lastOverlayH = r.height;

        if (!overlayEventsBound) {
          drawingOverlay.addEventListener('pointerdown', (e) => {
            if (!isPrimaryPointer(e) || toolMode === 'plate') return;
            e.preventDefault(); e.stopPropagation();
            if (toolMode === 'shape')  onShapePointerDown(e);
            else if (toolMode === 'mosaic') startMosaic(e, mosaicRange ? Number(mosaicRange.value) : 12);
            else if (toolMode === 'text') onTextPointerDown(e);
          });

          drawingOverlay.addEventListener('pointermove', (e) => {
            if (!isPrimaryPointer(e) || toolMode === 'plate') return;
            if (toolMode === 'shape')  { if (isDrawing) drawUserMoving(e); else onShapePointerMove(e); }
            else if (toolMode === 'mosaic') drawMosaicMoving(e);
            else if (toolMode === 'text') onTextPointerMove(e);
          });

          drawingOverlay.addEventListener('pointerup', (e) => {
            if (!isPrimaryPointer(e) || toolMode === 'plate') return;
            if (toolMode === 'shape')  { if (isDrawing) stopUserDrawing(e); else onShapePointerUp(e); }
            else if (toolMode === 'mosaic') stopMosaic(e);
            else if (toolMode === 'text') onTextPointerUp(e);
          });

          drawingOverlay.addEventListener('pointercancel', (e) => {
            if (!isPrimaryPointer(e) || toolMode === 'plate') return;
            if (toolMode === 'shape')  { if (isDrawing) stopUserDrawing(e); else onShapePointerUp(e); }
            else if (toolMode === 'mosaic') stopMosaic(e);
            else if (toolMode === 'text') onTextPointerUp(e);
          });

          staticImageContainer.addEventListener('pointerdown', onSelectStart, { passive: false });
          staticImageContainer.addEventListener('pointermove', onSelectMove,   { passive: false });
          staticImageContainer.addEventListener('pointerup',   onSelectEnd,    { passive: false });
          staticImageContainer.addEventListener('pointercancel', onSelectEnd,  { passive: false });
          overlayEventsBound = true;
        }

        drawOverlayContent();

        // 每次換縮圖都會呼叫本函式，監聽器只能建立一次，否則會累積
        if ('ResizeObserver' in window && !overlayResizeObserver) {
          overlayResizeObserver = new ResizeObserver(() => {
            const rr = staticImage.getBoundingClientRect();
            const bb = staticImageContainer.getBoundingClientRect();
            drawingOverlay.width = rr.width;
            drawingOverlay.height = rr.height;
            drawingOverlay.style.left = `${rr.left - bb.left}px`;
            drawingOverlay.style.top  = `${rr.top  - bb.top}px`;
            remapDrawingsOnResize(rr.width, rr.height);
            drawOverlayContent();
            renderCandidates();
          });
          overlayResizeObserver.observe(staticImageContainer);
        }
      }

      /* ===== Tool: Undo / Clear Edits ===== */
      // 依建立順序撤銷：刪掉最後建立的標註（不論是框線、馬賽克或文字）
      function undoLastShape() {
        const lists = { shapes: drawnShapes, mosaics: mosaicItems, texts: textItems };
        const latest = findLatestEdit(lists);
        if (!latest) return;
        const [removed] = lists[latest.kind].splice(latest.index, 1);
        if (dragShape === removed) { dragShape = null; isShapeDragging = false; shapeDragOrig = null; }
        drawOverlayContent();
      }

      function clearAllEdits() {
        if (activeTextEditor) {
          try { activeTextEditor.onblur = null; document.body.removeChild(activeTextEditor); } catch {}
          activeTextEditor = null;
          editingTextId = null;
        }
        drawnShapes = [];
        mosaicItems = [];
        textItems = [];
        isDrawing = false;
        currentShape = null;
        isMosaicDrawing = false;
        mosaicCurrent = null;
        isShapeDragging = false;
        dragShape = null;
        shapeDragOrig = null;
        try { clearPlateCrop(); } catch {}
        if (selectionBox) selectionBox.style.display = 'none';
        setOverlayInteractive(true);
        applyDefaultToolForSnapshot();
        drawOverlayContent();
      }

      /* ===== Right Pane: List Ops ===== */
      function clearAllGenerated() {
        if (!generatedItems.length) { alert('目前沒有可清除的截圖'); return; }
        const ok = confirm('確定要刪除所有截圖嗎？此動作無法復原。');
        if (!ok) return;
        generatedItems.forEach((item) => URL.revokeObjectURL(item.url));
        generatedItems.length = 0;
        if (generatedImagesArea) generatedImagesArea.innerHTML = '';
      }

      function downloadAllGenerated() {
        if (!generatedItems.length) { alert('目前沒有可下載的截圖'); return; }
        generatedItems.forEach((item, idx) => {
          const fileName = buildSnapshotFileName(item.ts, idx + 1);
          const a = document.createElement('a'); a.download = fileName; a.href = item.url;
          document.body.appendChild(a); a.click(); a.remove();
        });
      }

      function pushGeneratedItem(url) {
        const ts = Date.now();
        const id = `gen_${ts}_${Math.random().toString(36).slice(2,8)}`;
        const item = { id, url, ts };
        generatedItems.push(item);
        renderGeneratedCard(item);
      }

      function renderGeneratedCard(item) {
        const { id, url, ts } = item;
        const card = document.createElement('div'); card.className = 'generated-image-card';
        const inner = document.createElement('div'); inner.className = 'inner';
        const header = document.createElement('div'); header.className = 'header';
        const info = document.createElement('span'); info.textContent = `產生時間: ${new Date(ts).toLocaleString()}`;
        const btnRow = document.createElement('div'); btnRow.className = 'btn-row';
        const btnRemove = document.createElement('button'); btnRemove.textContent = '移除'; btnRemove.className = 'remove-btn';
        const btnDownload = document.createElement('button'); btnDownload.textContent = '下載'; btnDownload.className = 'download-btn';
        const img = document.createElement('img'); img.src = url; img.id = id;
        btnDownload.onclick = () => downloadImg(id, buildSnapshotFileName(ts));
        btnRemove.onclick = () => removeGeneratedItem(id);
        img.addEventListener('click', () => showPreview(url));
        header.append(info, btnRow);
        btnRow.append(btnRemove, btnDownload);
        inner.append(header, img);
        card.append(inner);
        generatedImagesArea.appendChild(card);
      }

      function rebuildGeneratedList() {
        generatedImagesArea.innerHTML = '';
        generatedItems.forEach(renderGeneratedCard);
      }

      function removeGeneratedItem(id) {
        const idx = generatedItems.findIndex(x => x.id === id);
        if (idx >= 0) URL.revokeObjectURL(generatedItems.splice(idx, 1)[0].url);
        const el = document.getElementById(id);
        if (el) el.closest('.generated-image-card')?.remove();
      }

      function downloadImg(elementId, filename) {
        const el = document.getElementById(elementId);
        if (!el?.src) return;
        const a = document.createElement('a'); a.download = filename; a.href = el.src;
        document.body.appendChild(a); a.click(); a.remove();
      }

      /* ===== Left/Right Sync + Mobile ===== */
      function syncRightHeightWithLeft() {
        const leftStage = container.querySelector('.editor-left');
        const rightPane = container.querySelector('.editor-right');
        if (!leftStage || !rightPane) return;
        rightPane.style.height = `${leftStage.offsetHeight}px`;
        if ('ResizeObserver' in window) {
          const ro = new ResizeObserver(() => { rightPane.style.height = `${leftStage.offsetHeight}px`; });
          ro.observe(leftStage);
        } else {
          window.addEventListener('resize', () => { rightPane.style.height = `${leftStage.offsetHeight}px`; });
        }
      }

      function disableRightPaneHeightOnMobile() {
        const mq = window.matchMedia('(max-width: 840px)');
        const rightPane = container.querySelector('.editor-right');
        const apply = () => {
          if (!rightPane) return;
          rightPane.style.height = mq.matches ? 'auto' : rightPane.style.height;
        };
        apply();
        if (mq.addEventListener) mq.addEventListener('change', apply);
        else mq.addListener && mq.addListener(apply);
      }

      /* ===== Plate Selection (plate tool) ===== */
      function onSelectStart(e) {
        if (!isPrimaryPointer(e) || toolMode !== 'plate') return;
        e.preventDefault(); e.stopPropagation();
        isDrawing = true;
        const rect = staticImage.getBoundingClientRect();
        startX = Math.round(e.clientX - rect.left);
        startY = Math.round(e.clientY - rect.top);
        currentX = startX; currentY = startY;
        selectionBox.style.display = 'block';
        selectionBox.style.left = `${startX}px`;
        selectionBox.style.top = `${startY}px`;
        selectionBox.style.width = '0px';
        selectionBox.style.height = '0px';
        staticImageContainer.setPointerCapture?.(e.pointerId);
      }

      function onSelectMove(e) {
        if (!isPrimaryPointer(e) || toolMode !== 'plate') return;
        e.preventDefault(); e.stopPropagation();
        const rect = staticImage.getBoundingClientRect();
        if (!isDrawing) {
          setHoverCandidate(candidateAt(e.clientX - rect.left, e.clientY - rect.top));
          return;
        }
        currentX = Math.round(e.clientX - rect.left);
        currentY = Math.round(e.clientY - rect.top);
        const width = currentX - startX;
        const height = currentY - startY;
        selectionBox.style.left = `${width > 0 ? startX : currentX}px`;
        selectionBox.style.top = `${height > 0 ? startY : currentY}px`;
        selectionBox.style.width = `${Math.abs(width)}px`;
        selectionBox.style.height = `${Math.abs(height)}px`;
      }

      function onSelectEnd(e) {
        if (!isPrimaryPointer(e) || toolMode !== 'plate') return;
        isDrawing = false;
        staticImageContainer.releasePointerCapture?.(e.pointerId);
        selectionBox.style.display = 'none';

        const dx = Math.abs(currentX - startX);
        const dy = Math.abs(currentY - startY);
        if (dx < dragThreshold && dy < dragThreshold) {
          // 點一下：命中候選車牌就用它（偵測框加留白）走同一個裁切流程
          const hit = candidateAt(startX, startY);
          if (hit) {
            // 截圖上的小圖用較緊的 previewCrop，送去辨識的仍用 crop（留白較多，辨識率較好）
            const { x, y, w, h } = hit.previewCrop || hit.crop;
            chosenCandidate = hit;
            finalCropCoords = { x1: x, y1: y, x2: x + w, y2: y + h };
            confirmCropArea({ ocrRect: hit.crop, plateBox: hit });
            return;
          }
          setOverlayInteractive(true);
          return;
        }

        // 以已擷取的縮圖為準（原始尺寸＝擷取當下的影片尺寸），不可讀即時影片畫面
        const displayW = staticImage.clientWidth;
        const displayH = staticImage.clientHeight;
        const actualW = staticImage.naturalWidth;
        const actualH = staticImage.naturalHeight;
        const scaleX = actualW / displayW;
        const scaleY = actualH / displayH;
        const x1 = Math.min(startX, currentX), y1 = Math.min(startY, currentY);
        const x2 = Math.max(startX, currentX), y2 = Math.max(startY, currentY);

        finalCropCoords = {
          x1: Math.round(x1 * scaleX),
          y1: Math.round(y1 * scaleY),
          x2: Math.round(x2 * scaleX),
          y2: Math.round(y2 * scaleY)
        };
        confirmCropArea({ plateBox: { ...finalCropCoords } });
      }

      // 從凍結的縮圖裁切（原圖像素）：擷取後影片若繼續播放或拖動時間軸，videoEl 已是另一個畫面
      function cropStaticImage({ x, y, w, h }) {
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        c.getContext('2d').drawImage(staticImage, x, y, w, h, 0, 0, w, h);
        return c;
      }

      // finalCropCoords：截圖上車牌小圖的範圍。ocrRect（選用）：送去辨識的範圍，預設同上。
      // plateBox（選用，原圖像素 x1/y1/x2/y2）：在縮圖上用紅框標出這個車牌。
      function confirmCropArea({ ocrRect = null, plateBox = null } = {}) {
        const cropW = finalCropCoords.x2 - finalCropCoords.x1;
        const cropH = finalCropCoords.y2 - finalCropCoords.y1;
        if (cropW <= 0 || cropH <= 0) return;

        try {
          const c = cropStaticImage({ x: finalCropCoords.x1, y: finalCropCoords.y1, w: cropW, h: cropH });
          const ocrCanvas = ocrRect ? cropStaticImage(ocrRect) : c;
          const ocrCrop = ocrRect || { x: finalCropCoords.x1, y: finalCropCoords.y1, w: cropW, h: cropH };
          if (plateBox) markChosenPlate(plateBox);
          plateImageInMemory = new Image();
          plateImageInMemory.src = c.toDataURL('image/jpeg');

          plateImg.src = plateImageInMemory.src;
          plateImg.style.display = 'block';
          const plateBar = container.querySelector('.plate-preview');
          if (plateBar?.style) plateBar.style.display = 'flex';

          plateImageInMemory.onload = () => {
            drawOverlayContent();
            restorePlatePreviewIfAny();
            setOverlayInteractive(true);
            setTool(lastNonPlateTool || 'shape');
          };

          // 通知其他模組（例如 ?collect=1 的樣本收集模式）有新的車牌裁切；
          // 必須在觸發 OCR 之前發出，收集模式才能把後續的辨識結果對應到這張裁切。
          window.dispatchEvent?.(new CustomEvent('vh:plate-cropped', {
            detail: {
              canvas: ocrCanvas,
              crop: ocrCrop,
              // 以擷取的縮圖為準（擷取後影片可能已播放或跳轉）
              videoSize: [staticImage.naturalWidth, staticImage.naturalHeight],
              time: snapshotTime
            }
          }));

          // 若使用者已勾選「自動辨識車牌」，裁切完成後立即觸發 PlateOCR 辨識並回填車牌欄位。
          if (state.ocr.isAutoEnabled && services.ocr?.recognize) {
            services.ocr.recognize(ocrCanvas);
          }
        } catch (e) {
          console.error('裁切失敗：', e);
        }
      }

      // 在選定的車牌外圍加一個紅框（與「紅框」工具畫的相同，可拖曳、可復原）。
      // 重選車牌時換掉上一次自動加的框；框線畫在車牌外側，不蓋住字。
      function markChosenPlate(box) {
        drawnShapes = drawnShapes.filter((s) => s.id !== autoPlateShapeId);
        const { sx, sy } = displayScale();
        const thickness = Number(lineThicknessInput?.value || 5);
        const pad = thickness / 2 + 1;
        const x1 = box.x1 * sx - pad, y1 = box.y1 * sy - pad;
        const x2 = box.x2 * sx + pad, y2 = box.y2 * sy + pad;
        autoPlateShapeId = `shape_plate_${Date.now()}`;
        drawnShapes.push({
          id: autoPlateShapeId, type: 'rectangle', thickness,
          startX: x1, startY: y1, endX: x2, endY: y2, angle: 0,
          width: x2 - x1, height: y2 - y1, seq: ++editSeq
        });
        drawOverlayContent();
      }

      /* ===== Plate Candidates (auto detection) ===== */
      function clearCandidates() {
        detectSeq++;
        plateCandidates = [];
        hoverCandidate = null;
        chosenCandidate = null;
        clearTimeout(candidateHintTimer);
        candidateLayer?.querySelectorAll('.plate-candidate-hint').forEach((el) => el.remove());
        setDetectStatus(null);
        renderCandidates();
      }

      async function requestPlateCandidates() {
        clearCandidates();
        if (!state.ocr.isAutoEnabled || !services.ocr?.detect) return;
        const seq = detectSeq;
        try {
          await staticImage.decode?.();
          if (seq !== detectSeq) return;
          // 先顯示整張偵測的候選（編號由左到右），切塊找到的遠處小車牌隨後接在後面編號，
          // 已顯示的候選不換位置也不改編號
          const byX = (list) => [...list].sort((a, b) => a.x1 - b.x1);
          // 進度：整張算 1 步、每個切塊各 1 步
          setDetectStatus('偵測車牌中…', 0);
          const found = await services.ocr.detect(staticImage, {
            onPartial: (boxes) => {
              if (seq !== detectSeq) return;
              plateCandidates = byX(boxes);
              renderCandidates();
            },
            onProgress: ({ stage, done, total }) => {
              if (seq !== detectSeq) return;
              if (stage === 'tiles') setDetectStatus(`補找遠處車牌 ${done}/${total}…`, (1 + done) / (1 + total));
            },
            isCancelled: () => seq !== detectSeq
          });
          if (seq !== detectSeq) return;  // 偵測期間已換縮圖
          plateCandidates = [...plateCandidates, ...byX(found.filter((b) => !plateCandidates.includes(b)))];
          renderCandidates();
          if (found.length) setDetectStatus(`找到 ${found.length} 個車牌`, 1, { hideAfter: 2500 });
          else {
            setDetectStatus(null);
            showCandidateHint('未偵測到車牌，請拖曳框選');
          }
        } catch (e) {
          if (seq === detectSeq) {
            console.error('車牌偵測失敗：', e);
            setDetectStatus(null);
          }
        }
      }

      // 偵測進度標籤：text 為 null 時隱藏；fraction 0～1 為進度條長度。只是提示，不擋手動框選與編輯。
      function setDetectStatus(text, fraction = 0, { hideAfter = 0 } = {}) {
        if (!detectStatus) return;
        clearTimeout(detectStatusTimer);
        if (text == null) { detectStatus.style.display = 'none'; return; }
        detectStatus.querySelector('.text').textContent = text;
        detectStatus.querySelector('.fill').style.width = `${Math.round(fraction * 100)}%`;
        detectStatus.classList.toggle('is-done', !!hideAfter);  // 最後的結果訊息不顯示進度條
        // 對齊縮圖右上角（容器可能比縮圖寬）
        detectStatus.style.top = `${staticImage.offsetTop + 8}px`;
        detectStatus.style.right = `${staticImageContainer.clientWidth - (staticImage.offsetLeft + staticImage.clientWidth) + 8}px`;
        detectStatus.style.display = 'flex';
        if (hideAfter) detectStatusTimer = setTimeout(() => { detectStatus.style.display = 'none'; }, hideAfter);
      }

      function displayScale() {
        return {
          sx: staticImage.clientWidth / (staticImage.naturalWidth || 1),
          sy: staticImage.clientHeight / (staticImage.naturalHeight || 1)
        };
      }

      // 顯示座標（相對縮圖左上角）→ 命中的候選。先看框左上方的編號標籤（小框時比框好點），
      // 再看框本身；框重疊時取分數高者。
      function candidateAt(px, py) {
        const { sx, sy } = displayScale();
        // 標籤範圍對應 CSS .plate-candidate::before（left -2px、top -18px、高 16px），左右上下各放寬幾 px
        for (const c of plateCandidates) {
          const lx = c.x1 * sx - 2, ly = c.y1 * sy - 18;
          const lw = 8 + 8 * String(plateCandidates.indexOf(c) + 1).length;
          if (px >= lx - 4 && px <= lx + lw + 4 && py >= ly - 4 && py <= ly + 16 + 2) return c;
        }
        let best = null;
        for (const c of plateCandidates) {
          const cx = (c.x1 + c.x2) / 2 * sx, cy = (c.y1 + c.y2) / 2 * sy;
          const hw = Math.max((c.x2 - c.x1) * sx, candidateMinHit) / 2;
          const hh = Math.max((c.y2 - c.y1) * sy, candidateMinHit) / 2;
          if (Math.abs(px - cx) <= hw && Math.abs(py - cy) <= hh && (!best || c.score > best.score)) best = c;
        }
        return best;
      }

      function setHoverCandidate(c) {
        if (c === hoverCandidate) return;
        hoverCandidate = c;
        renderCandidates();
      }

      function showCandidateHint(text) {
        if (!candidateLayer) return;
        const hint = document.createElement('div');
        hint.className = 'plate-candidate-hint';
        hint.textContent = text;
        candidateLayer.appendChild(hint);
        candidateLayer.style.display = toolMode === 'plate' ? 'block' : 'none';
        clearTimeout(candidateHintTimer);
        candidateHintTimer = setTimeout(() => hint.remove(), 4000);
      }

      function renderCandidates() {
        if (!candidateLayer) return;
        candidateLayer.querySelectorAll('.plate-candidate').forEach((el) => el.remove());
        const visible = toolMode === 'plate' && staticImage.style.display !== 'none';
        const hasHint = !!candidateLayer.querySelector('.plate-candidate-hint');
        candidateLayer.style.display = visible && (plateCandidates.length || hasHint) ? 'block' : 'none';
        if (!visible || !plateCandidates.length) return;
        const r = staticImage.getBoundingClientRect();
        const base = staticImageContainer.getBoundingClientRect();
        candidateLayer.style.left = `${r.left - base.left}px`;
        candidateLayer.style.top = `${r.top - base.top}px`;
        candidateLayer.style.width = `${r.width}px`;
        candidateLayer.style.height = `${r.height}px`;
        const { sx, sy } = displayScale();
        plateCandidates.forEach((c, i) => {
          const el = document.createElement('div');
          el.className = 'plate-candidate'
            + (c === hoverCandidate ? ' is-hover' : '')
            + (c === chosenCandidate ? ' is-chosen' : '');
          el.style.left = `${c.x1 * sx}px`;
          el.style.top = `${c.y1 * sy}px`;
          el.style.width = `${(c.x2 - c.x1) * sx}px`;
          el.style.height = `${(c.y2 - c.y1) * sy}px`;
          el.dataset.index = String(i + 1);
          candidateLayer.appendChild(el);
        });
      }

      function restorePlatePreviewIfAny() {
        const plateBar = container.querySelector('.plate-preview');
        if (!plateBar) return;
        if (plateImageInMemory) {
          plateImg.src = plateImageInMemory.src;
          plateImg.style.display = 'block';
          plateBar.style.display = 'flex';
          drawOverlayContent?.();
        } else {
          plateImg.style.display = 'none';
          plateBar.style.display = 'none';
        }
      }

      function clearPlateCrop() {
        plateImageInMemory = null;
        finalCropCoords = {};
        if (plateImg) {
          plateImg.removeAttribute('src');
          plateImg.style.display = 'none';
        }
        const plateBar = container.querySelector('.plate-preview');
        if (plateBar) plateBar.style.display = 'none';
        drawOverlayContent?.();
        setOverlayInteractive(true);
      }

      /* ===== Overlay Repaint ===== */
      function drawOverlayContent() {
        const ctx = drawingOverlay.getContext('2d');
        ctx.clearRect(0, 0, drawingOverlay.width, drawingOverlay.height);
        if (mosaicItems.length) drawMosaicOverlay(ctx);
        if (drawnShapes.length > 0) {
          const displayW = staticImage.clientWidth;
          const displayH = staticImage.clientHeight;
          drawAllUserShapes(ctx, displayW, displayH, true);
        }
        if (dragShape) drawShapeSelectionHandles(ctx, dragShape);
        if (textItems.length) {
          ctx.save();
          textItems.forEach(t => {
            ctx.font = t.font || `bold ${getTextSize()}px sans-serif`;
            ctx.textAlign = t.align || 'left';
            ctx.textBaseline = t.baseline || 'alphabetic';
            if (t.stroke) { ctx.strokeStyle = t.stroke; ctx.lineWidth = 2; ctx.strokeText(t.text, t.x, t.y); }
            ctx.fillStyle = t.fill || getTextColor();
            ctx.fillText(t.text, t.x, t.y);
          });
          ctx.restore();
        }
        if (plateImageInMemory) drawPlateOnCanvas(ctx, staticImage.clientWidth, staticImage.clientHeight, true);
      }

      /* ===== Plate Paste ===== */
      // margin 必須用「相對 targetW 的比例」而非固定像素：drawPlateOnCanvas 會被
      // 兩種截然不同的畫布尺度呼叫——編輯區預覽用 drawingOverlay.width/height
      // （例如 850×480），產生最終截圖時用 finalCanvas.width/height（即
      // staticImage.naturalWidth/naturalHeight，例如 1920×1080，往往是編輯區的
      // 2~3 倍以上）。車牌框的寬高用 targetW * scalePercent 換算，會正確等比例
      // 縮放；但若 margin 是固定像素，同樣的留白在大圖裡佔比會縮小超過一倍，
      // 導致車牌框在編輯區與最終輸出之間的「相對位置」不一致（框被不成比例地拉向
      // 邊界），使貼齊車牌框畫的箭頭尾端輸出後對不上。改為 targetW * MARGIN_RATIO
      // 後，留白占畫布寬度的比例在任何尺度下都固定，車牌框相對位置才會一致。
      const MARGIN_RATIO = 0.02; // 依 16px 在編輯區典型顯示寬度(~850px)下的視覺比例反推
      function drawPlateOnCanvas(ctx, targetW, targetH, isOverlay = false) {
        if (!plateImageInMemory) return;
        const position = platePositionSelect.value || 'bottomRight';
        const scalePercent = (Number(plateScaleInput.value) || 30) / 100;
        const margin = targetW * MARGIN_RATIO;
        const ow = plateImageInMemory.width, oh = plateImageInMemory.height;
        let w = targetW * scalePercent;
        let h = (w / ow) * oh;
        let x, y;
        switch (position) {
          case 'topRight':   x = targetW - w - margin; y = margin; break;
          case 'topLeft':    x = margin; y = margin; break;
          case 'bottomLeft': x = margin; y = targetH - h - margin; break;
          case 'bottomRight':
          default:           x = targetW - w - margin; y = targetH - h - margin; break;
        }

        // Draw image first, then stroke border
        ctx.drawImage(plateImageInMemory, x, y, w, h);
        ctx.save();
        ctx.strokeStyle = '#e53935';
        ctx.lineWidth = isOverlay ? 3 : 4;
        ctx.strokeRect(x, y, w, h);
        ctx.restore();
      }

      /* ===== Shape Drawing (Rect / Circle) ===== */
      function startUserDrawing(e) {
        if (!isPrimaryPointer(e)) return;
        e.preventDefault();
        isDrawing = true;
        const rect = drawingOverlay.getBoundingClientRect();
        startX = e.clientX - rect.left;
        startY = e.clientY - rect.top;
        currentShape = {
          id: `shape_${Date.now()}_${Math.random().toString(36).slice(2,8)}`,
          type: drawingShapeSelect?.value || 'rectangle',
          thickness: Number(lineThicknessInput?.value || 5),
          startX, startY, endX: startX, endY: startY, angle: 0, width: 0, height: 0
        };
      }

      function drawUserMoving(e) {
        if (!isDrawing || !currentShape) return;
        e.preventDefault();
        const rect = drawingOverlay.getBoundingClientRect();
        currentX = e.clientX - rect.left;
        currentY = e.clientY - rect.top;
        const dx = currentX - startX;
        const dy = currentY - startY;

        if (currentShape.type === 'arrow') {
          // 箭頭：方向完全由 start→end 兩點決定，不套用旋轉座標系，
          // width/height 僅作為 dragThreshold 判斷用途（絕對值距離）。
          currentShape.width  = Math.abs(dx);
          currentShape.height = Math.abs(dy);
          currentShape.angle  = 0;
        } else if (rotationCheckbox?.checked) {
          currentShape.width  = Math.sqrt(dx*dx + dy*dy);
          currentShape.height = currentShape.width * 0.5;
          currentShape.angle  = Math.atan2(dy, dx);
        } else {
          currentShape.width  = Math.abs(dx);
          currentShape.height = Math.abs(dy);
          currentShape.angle  = 0;
        }
        currentShape.endX = currentX;
        currentShape.endY = currentY;
        drawOverlayContent();
        const ctx = drawingOverlay.getContext('2d');
        drawShape(ctx, currentShape, 1, 1);
      }

      function stopUserDrawing() {
        if (!isDrawing || !currentShape) return;
        isDrawing = false;
        const valid = currentShape.type === 'arrow'
          ? Math.hypot(currentShape.endX - currentShape.startX, currentShape.endY - currentShape.startY) > dragThreshold
          : (currentShape.width > dragThreshold && currentShape.height > dragThreshold);
        if (valid) drawnShapes.push({ ...currentShape, seq: ++editSeq });
        currentShape = null;
        drawOverlayContent();
      }

      function clearAllDrawings() {
        drawnShapes = [];
        textItems = [];
        mosaicItems = [];
        isShapeDragging = false;
        dragShape = null;
        shapeDragOrig = null;
        drawOverlayContent();
      }

      /* ===== Shape Dragging（方框/圓框/箭頭：整體拖曳＋箭頭端點拖曳） =====
       * 沿用 text 工具已驗證的「先命中測試 → 命中則拖曳，否則落入新建」分支模式：
       * pointerdown 時先呼叫 hitDrawnShape()，命中就記錄拖曳狀態並在 pointerup 前攔截，
       * 完全不進入 startUserDrawing()；沒命中才照舊呼叫 startUserDrawing() 開始畫新形狀。
       */
      function onShapePointerDown(e) {
        const pt = toOverlayCoord(e);
        const hit = hitDrawnShape(pt.x, pt.y);
        if (!hit) {
          dragShape = null; // 確保先前選取的把手清除
          startUserDrawing(e);
          return;
        }
        e.preventDefault(); e.stopPropagation();
        isShapeDragging = true;
        dragShape = hit.shape;
        dragShapeMode = hit.mode; // 'body' | 'start' | 'end'
        shapeDragStartX = pt.x; shapeDragStartY = pt.y;
        shapeDragOrig = { startX: hit.shape.startX, startY: hit.shape.startY, endX: hit.shape.endX, endY: hit.shape.endY };
        drawingOverlay.setPointerCapture?.(e.pointerId);
        drawOverlayContent();
      }

      function onShapePointerMove(e) {
        if (!isShapeDragging || !dragShape) {
          const pt = toOverlayCoord(e);
          const hit = hitDrawnShape(pt.x, pt.y);
          drawingOverlay.style.cursor = hit ? (hit.mode === 'body' ? 'move' : 'pointer') : 'crosshair';
          return;
        }
        e.preventDefault(); e.stopPropagation();
        const pt = toOverlayCoord(e);
        const dx = pt.x - shapeDragStartX;
        const dy = pt.y - shapeDragStartY;

        if (dragShapeMode === 'start') {
          // 箭頭起點端點縮放（僅箭頭支援）
          dragShape.startX = shapeDragOrig.startX + dx;
          dragShape.startY = shapeDragOrig.startY + dy;
        } else if (dragShapeMode === 'end') {
          // 箭頭終點端點縮放（僅箭頭支援）
          dragShape.endX = shapeDragOrig.endX + dx;
          dragShape.endY = shapeDragOrig.endY + dy;
        } else {
          // 整體位移：矩形/圓形/箭頭通用，起訖點同步平移，angle/width/height 維持不變
          dragShape.startX = shapeDragOrig.startX + dx;
          dragShape.startY = shapeDragOrig.startY + dy;
          dragShape.endX = shapeDragOrig.endX + dx;
          dragShape.endY = shapeDragOrig.endY + dy;
        }
        drawOverlayContent();
      }

      function onShapePointerUp(e) {
        if (!isShapeDragging) return;
        drawingOverlay.releasePointerCapture?.(e.pointerId);
        isShapeDragging = false;
        shapeDragOrig = null;
        drawOverlayContent();
      }

      function drawShape(ctx, shape, scaleX, scaleY) {
        if (shape.type === 'arrow') {
          // 箭頭方向與三角形形狀「必須」完全在 overlay 原始座標系下計算完成
          // （角度、三角形頂點、線身回縮中點皆是），最後才把每一個點分別乘上
          // scaleX / scaleY 轉換到目標座標系（呼叫端 overlay 顯示或最終輸出解析度）。
          // 這與矩形/圓形「先在局部座標系建好形狀、再套用縮放」的作法一致；
          // 絕不可先用 scaleX/scaleY 縮放端點座標，才在被縮放後（可能非等比）的座標系
          // 上用單一 angle/arrowLength 反推三角形頂點 —— 一旦 scaleX ≠ scaleY，
          // 該座標系其實已經是非等比拉伸過的，此時算出的 angle 與三角形頂點會失真，
          // 導致三角形整體扭曲、連帶線身可見終點（三角形底邊中點）跟著偏移，
          // 造成頭尾兩端在編輯區與最終輸出之間都對不上。
          drawArrowShape(
            ctx,
            shape.startX, shape.startY,
            shape.endX,   shape.endY,
            '#e53935', shape.thickness,
            scaleX, scaleY
          );
          return;
        }
        ctx.strokeStyle = '#e53935';
        ctx.lineWidth = shape.thickness * scaleX;
        ctx.save();
        const cx = (shape.startX + (shape.endX - shape.startX) / 2) * scaleX;
        const cy = (shape.startY + (shape.endY - shape.startY) / 2) * scaleY;
        ctx.translate(cx, cy);
        ctx.rotate(shape.angle);
        if (shape.type === 'rectangle') {
          const w = shape.width * scaleX;
          const h = shape.height * scaleY;
          ctx.strokeRect(-w / 2, -h / 2, w, h);
        } else if (shape.type === 'circle') {
          const rx = (shape.width / 2) * scaleX;
          const ry = (shape.height / 2) * scaleY;
          ctx.scale(1, ry / rx);
          ctx.beginPath(); ctx.arc(0, 0, rx, 0, Math.PI * 2); ctx.stroke();
        }
        ctx.restore();
      }

      // 箭頭繪製（移植自參考範例的等比例三角形箭頭演算法）：
      // 依線段長度動態計算箭頭尖端大小，主線只畫到三角形底邊中點避免圓頭穿出。
      //
      // 重要：x1,y1,x2,y2 必須是「編輯區 overlay 原始座標系」下的端點座標（未縮放）。
      // 角度（angle）、arrowLength 的 12~35px clamp、三角形頂點、線身回縮中點（mid）
      // 全部都在這個原始座標系下計算完成，確保方向與比例永遠與編輯區顯示完全一致；
      // 只有算好之後的「最終要畫的每一個點」才在最後一步分別乘上 scaleX / scaleY
      // 轉換到呼叫端座標系（overlay 顯示時傳 1,1；輸出到最終解析度時傳實際縮放倍率）。
      // 絕不可先用 scaleX/scaleY 縮放端點座標、才在縮放後座標系重新計算角度與三角形，
      // 一旦 scaleX ≠ scaleY（非等比縮放），該座標系其實已經是被拉伸過的，
      // 算出的角度與三角形頂點會失真，導致箭頭整體扭曲、頭尾兩端位置對不上編輯區。
      function drawArrowShape(ctx, x1, y1, x2, y2, color, lineWidth, scaleX = 1, scaleY = 1) {
        const lineLength = Math.hypot(x2 - x1, y2 - y1);
        if (lineLength < 2) return;

        ctx.save();
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineCap = 'round';
        ctx.lineWidth = Math.max(1, (lineWidth || 5) * scaleX);

        // ---- 以下全部在 overlay 原始座標系（未縮放）計算 ----
        const angle = Math.atan2(y2 - y1, x2 - x1);
        let arrowLength = lineLength * 0.12;
        if (arrowLength < 12) arrowLength = 12;
        if (arrowLength > 35) arrowLength = 35;

        const arrowWidthAngle = Math.PI / 6; // 30 度
        const x3 = x2 - arrowLength * Math.cos(angle - arrowWidthAngle);
        const y3 = y2 - arrowLength * Math.sin(angle - arrowWidthAngle);
        const x4 = x2 - arrowLength * Math.cos(angle + arrowWidthAngle);
        const y4 = y2 - arrowLength * Math.sin(angle + arrowWidthAngle);

        const midX = (x3 + x4) / 2;
        const midY = (y3 + y4) / 2;

        // ---- 最後一步：每個點分別乘上 scaleX / scaleY 轉換到目標座標系 ----
        ctx.beginPath();
        ctx.moveTo(x1 * scaleX, y1 * scaleY);
        ctx.lineTo(midX * scaleX, midY * scaleY);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(x2 * scaleX, y2 * scaleY);
        ctx.lineTo(x3 * scaleX, y3 * scaleY);
        ctx.lineTo(x4 * scaleX, y4 * scaleY);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }

      function drawAllUserShapes(ctx, finalW, finalH, isOverlay = false) {
        if (!drawnShapes.length) return;
        let scaleX = 1, scaleY = 1;
        if (!isOverlay) {
          const displayW = staticImage.clientWidth || finalW;
          const displayH = staticImage.clientHeight || finalH;
          scaleX = finalW / displayW;
          scaleY = finalH / displayH;
        }
        drawnShapes.forEach(s => drawShape(ctx, s, scaleX, scaleY));
      }

      /* ===== Shape Hit Testing（方框/圓框/箭頭：整體拖曳＋箭頭端點編輯共用命中測試） =====
       * 統一規則：
       *  1. 只認「框線／箭頭線身」附近（容忍值 shapeHitTolerance），不認內部面積 —— 符合空心框視覺、
       *     並大幅降低「框包框」誤觸機率；點在框內部空白處視為未命中，會落入新建流程。
       *  2. z-order：多個形狀同時落在容忍值內時，後畫的（陣列尾端）優先命中，與既有 hitTextItem 一致。
       *  3. 旋轉（angle）處理：矩形/圓形命中測試前，先用該形狀「自己的」angle 做反旋轉座標轉換，
       *     angle===0 時反旋轉退化為原始座標，等於自動相容未旋轉形狀，無需額外分支。
       */
      function distanceToSegment(px, py, x1, y1, x2, y2) {
        const A = px - x1, B = py - y1, C = x2 - x1, D = y2 - y1;
        const dot = A * C + B * D, lenSq = C * C + D * D;
        const param = lenSq !== 0 ? dot / lenSq : -1;
        const xx = param < 0 ? x1 : (param > 1 ? x2 : x1 + param * C);
        const yy = param < 0 ? y1 : (param > 1 ? y2 : y1 + param * D);
        return Math.hypot(px - xx, py - yy);
      }

      // 將滑鼠座標轉換到形狀自身（以中心為原點、反旋轉後）的局部座標系
      function toShapeLocalCoord(shape, x, y) {
        const cx = shape.startX + (shape.endX - shape.startX) / 2;
        const cy = shape.startY + (shape.endY - shape.startY) / 2;
        const dx = x - cx, dy = y - cy;
        const cos = Math.cos(-shape.angle || 0), sin = Math.sin(-shape.angle || 0);
        return { x: dx * cos - dy * sin, y: dx * sin + dy * cos };
      }

      function hitRectEdge(shape, x, y, tolerance) {
        const { x: lx, y: ly } = toShapeLocalCoord(shape, x, y);
        const hw = shape.width / 2, hh = shape.height / 2;
        // 在包圍盒的容忍帶內，且落在「邊界附近」而非中心大片空白
        const nearOuter = Math.abs(lx) <= hw + tolerance && Math.abs(ly) <= hh + tolerance;
        if (!nearOuter) return false;
        const nearVerticalEdge   = Math.abs(Math.abs(lx) - hw) <= tolerance && Math.abs(ly) <= hh + tolerance;
        const nearHorizontalEdge = Math.abs(Math.abs(ly) - hh) <= tolerance && Math.abs(lx) <= hw + tolerance;
        return nearVerticalEdge || nearHorizontalEdge;
      }

      function hitCircleEdge(shape, x, y, tolerance) {
        const { x: lx, y: ly } = toShapeLocalCoord(shape, x, y);
        const rx = shape.width / 2, ry = shape.height / 2;
        if (rx <= 0 || ry <= 0) return false;
        // 橢圓長短軸校正：把 ly 依 rx/ry 比例縮放回「正圓」座標系後，再用圓周距離判斷
        const correctedY = ly * (rx / ry);
        const dist = Math.hypot(lx, correctedY);
        return Math.abs(dist - rx) <= tolerance;
      }

      function hitArrowLine(shape, x, y, tolerance) {
        return distanceToSegment(x, y, shape.startX, shape.startY, shape.endX, shape.endY) <= tolerance;
      }

      // 箭頭專屬：先判斷是否命中端點把手（比線身優先），回傳 'start' | 'end' | null
      function hitArrowEndpoint(shape, x, y, tolerance) {
        if (Math.hypot(x - shape.startX, y - shape.startY) <= tolerance) return 'start';
        if (Math.hypot(x - shape.endX,   y - shape.endY)   <= tolerance) return 'end';
        return null;
      }

      // 統一命中測試入口：回傳 { shape, mode } 或 null。mode 為 'start'|'end'（僅箭頭端點）或 'body'（整體拖曳）。
      function hitDrawnShape(x, y) {
        for (let i = drawnShapes.length - 1; i >= 0; i--) {
          const s = drawnShapes[i];
          if (s.type === 'arrow') {
            const ep = hitArrowEndpoint(s, x, y, shapeEndpointTolerance);
            if (ep) return { shape: s, mode: ep };
            if (hitArrowLine(s, x, y, shapeHitTolerance)) return { shape: s, mode: 'body' };
          } else if (s.type === 'rectangle') {
            if (hitRectEdge(s, x, y, shapeHitTolerance)) return { shape: s, mode: 'body' };
          } else if (s.type === 'circle') {
            if (hitCircleEdge(s, x, y, shapeHitTolerance)) return { shape: s, mode: 'body' };
          }
        }
        return null;
      }

      function drawShapeSelectionHandles(ctx, shape) {
        if (shape.type !== 'arrow') return; // 目前僅箭頭提供端點把手（矩形/圓形僅整體拖曳）
        [[shape.startX, shape.startY], [shape.endX, shape.endY]].forEach(([hx, hy]) => {
          ctx.save();
          ctx.beginPath();
          ctx.arc(hx, hy, 6, 0, Math.PI * 2);
          ctx.fillStyle = '#ffffff';
          ctx.fill();
          ctx.strokeStyle = '#007bff';
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.restore();
        });
      }

      /* ===== Text Editing ===== */
      function toOverlayCoord(e) {
        const rect = drawingOverlay.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
      }

      function hitTextItem(x, y) {
        const ctx = drawingOverlay.getContext('2d');
        for (let i = textItems.length - 1; i >= 0; i--) {
          const t = textItems[i];
          ctx.save();
          ctx.font = t.font || `bold ${getTextSize()}px sans-serif`;
          const m = ctx.measureText(t.text || '');
          const w = m.width;
          const h = (m.actualBoundingBoxAscent || 12) + (m.actualBoundingBoxDescent || 4);
          const left = t.align === 'center' ? t.x - w / 2 : (t.align === 'right' ? t.x - w : t.x);
          const top  = t.y - h;
          ctx.restore();
          if (x >= left && x <= left + w && y >= top && y <= top + h) return t;
        }
        return null;
      }

      function onTextPointerDown(e) {
        if (activeTextEditor) return;
        if (e.detail > 1) return; // 避免連點干擾
        const pt = toOverlayCoord(e);              // ← 區域變數集中在前
        const x = pt.x, y = pt.y;
        const hit = hitTextItem(x, y);
        if (hit) {
          // ★ 命中文本 → 準備拖曳（是否進編輯由 pointerUp 判定）
          isTextDragging = true;
          dragText = hit;
          dragStartX = x;  dragStartY = y;
          dragOrigX  = hit.x; dragOrigY  = hit.y;
          drawingOverlay.setPointerCapture?.(e.pointerId);
          e.preventDefault(); e.stopPropagation();
          return;
        }
        // 未命中文本 → 直接建立新文字
        openTextEditor({
          mode: 'create',
          seed: {
            x, y,
            text: '',
            font: `bold ${getTextSize()}px sans-serif`,
            fill: getTextColor(),
            align: 'left',
            baseline: 'alphabetic'
          }
        });
      }

      function onTextPointerMove(e) {
        // 未在拖曳：可選擇顯示游標提示
        if (!isTextDragging || !dragText) {
          // 可選：命中即顯示移動游標，否則顯示文字游標
          const pt = toOverlayCoord(e);
          const x = pt.x, y = pt.y;
          drawingOverlay.style.cursor = hitTextItem(x, y) ? 'move' : 'text';
          return;
        }
        // 正在拖曳：更新目標文字位置
        const pt = toOverlayCoord(e);
        const x = pt.x, y = pt.y;
        const dx = x - dragStartX;
        const dy = y - dragStartY;
        dragText.x = dragOrigX + dx;
        dragText.y = dragOrigY + dy;
        drawOverlayContent();
      }

      function onTextPointerUp(e) {
        if (!isTextDragging) return;
        drawingOverlay.releasePointerCapture?.(e.pointerId);
        const pt = toOverlayCoord(e);
        const x = pt.x, y = pt.y;
        const moved = Math.hypot(x - dragStartX, y - dragStartY) > textDragThreshold;
        const item = dragText;
        // 重置拖曳狀態
        isTextDragging = false;
        dragText = null;
        if (!moved) {
          // 幾乎沒移動 → 視為點一下 → 進入編輯
          return openTextEditor({ mode: 'edit', item });
        }
        // 有移動 → 位置已經在 move 階段更新，這裡只需重繪
        drawOverlayContent();
      }

      function openTextEditor({ mode, seed, item }) {
        if (activeTextEditor) return;
        const rect = drawingOverlay.getBoundingClientRect();
        const isEdit = mode === 'edit';
        const x = isEdit ? item.x : seed.x;
        const y = isEdit ? item.y : seed.y;
        const font = isEdit ? item.font : (seed.font || `bold ${getTextSize()}px sans-serif`);
        const fill = isEdit ? item.fill : (seed.fill || getTextColor());
        const initialText = isEdit ? (item.text || '') : (seed.text || '');
        editingTextId = isEdit ? item.id : null;
        const vx = rect.left + x;
        const vy = rect.top + y;
        const sx = window.scrollX, sy = window.scrollY;
        const keepScroll = () => window.scrollTo(sx, sy);
        const onScrollLock = () => keepScroll();
        const input = document.createElement('input');
        const mctx = document.createElement('canvas').getContext('2d');
        mctx.font = font;
        const sampleText = (initialText && initialText.trim().length > 0) ? initialText : 'M';
        const metrics = mctx.measureText(sampleText);
        const ascent  = metrics.actualBoundingBoxAscent || (parseInt(font, 10) || getTextSize());
        const descent = metrics.actualBoundingBoxDescent || 0;
        const textW   = mctx.measureText(initialText || '').width;
        const align    = isEdit ? (item.align    || 'left')       : (seed.align    || 'left');
        const baseline = isEdit ? (item.baseline || 'alphabetic') : (seed.baseline || 'alphabetic');
        let topPx = vy - ascent - 5;
        let leftPx = vx;
        input.type = 'text';
        input.value = initialText;
        input.placeholder = isEdit ? '' : '輸入文字';
        if (align === 'center') leftPx = vx - textW / 2;
        if (align === 'right')  leftPx = vx - textW;
        input.style.position = 'fixed';
        input.style.left = `${leftPx}px`;
        input.style.top  = `${topPx}px`;
        input.style.font = font;
        input.style.color = fill;
        input.style.border = '0';
        input.style.padding = '0 2px';
        input.style.lineHeight = `${Math.ceil(ascent + descent)}px`;
        input.style.background = '#fff';
        input.style.zIndex = '9999';
        input.style.borderRadius = '4px';
        input.style.maxWidth = '60vw';
        input.style.textAlign = align;
        input.style.boxSizing = 'content-box';
        input.autocapitalize = 'off';
        input.autocomplete = 'off';
        input.autocorrect = 'off';
        input.spellcheck = false;
        input.setAttribute('inputmode', 'text');

        document.body.appendChild(input);
        window.addEventListener('scroll', onScrollLock, { passive: false });
        activeTextEditor = input;

        const onOutsideTap = (ev) => {
          if (ev.target !== input) { ev.preventDefault?.(); ev.stopPropagation?.(); cancelAndFinish(); }
        };
        drawingOverlay.addEventListener('pointerdown', onOutsideTap, true);
        staticImageContainer?.addEventListener('pointerdown', onOutsideTap, true);
        document.addEventListener('pointerdown', onOutsideTap, true);

        setTimeout(() => { input.focus(); input.select(); }, 0);

        const onBlur = () => finish(true);
        input.addEventListener('blur', onBlur);

        let finishing = false;
        let finished = false;
        function cleanupCommon() {
          if (finishing) return; finishing = true;
          window.removeEventListener('scroll', onScrollLock);
          drawingOverlay.removeEventListener('pointerdown', onOutsideTap, true);
          staticImageContainer?.removeEventListener('pointerdown', onOutsideTap, true);
          document.removeEventListener('pointerdown', onOutsideTap, true);
          try { document.body.removeChild(input); } catch {}
          activeTextEditor = null;
        }

        function cancelAndFinish() {
          // 若有輸入文字，視為送出；否則視為取消
          const hasText = ((input.value || '').trim().length > 0);
          // 先移除 blur 監聽，避免外點 → 移除 input → blur 再次觸發 finish 的重入
          input.removeEventListener('blur', onBlur);
          // 交給 finish 統一處理（finish 內會負責 cleanup / 狀態變更 / 重繪）
          finish(hasText);
        }

        function finish(commit) {
          if (finished) return; finished = true;
          cleanupCommon();
          window.scrollTo(sx, sy);
          const newText = (input.value || '').trim();
          if (!commit) { editingTextId = null; return; }
          if (isEdit) {
            const idx = textItems.findIndex(t => t.id === editingTextId);
            if (newText.length === 0) { if (idx >= 0) textItems.splice(idx, 1); }
            else if (idx >= 0) { textItems[idx].text = newText; textItems[idx].font = font; textItems[idx].fill = fill; }
            editingTextId = null;
            drawOverlayContent();
            return;
          }
          if (newText.length === 0) { editingTextId = null; return; }
          textItems.push({ id: crypto.randomUUID(), x, y, text: newText, font, fill, align: seed.align || 'left', baseline: seed.baseline || 'alphabetic', seq: ++editSeq });
          editingTextId = null;
          drawOverlayContent();
        }
        input.addEventListener('keydown', (e) => {
          const isEnter = (e.key === 'Enter');
          const isEsc   = (e.key === 'Escape');
          if (!isEnter && !isEsc) return;
          input.removeEventListener('blur', onBlur);
          if (isEnter) { finish(true); return;}
          if (isEsc) { input.value = ''; finish(false); return; }
        });
      }

      /* ===== Mosaic ===== */
      function startMosaic(e, block) {
        e.preventDefault(); e.stopPropagation();
        isMosaicDrawing = true;
        const rect = drawingOverlay.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        mosaicCurrent = { startX: x, startY: y, endX: x, endY: y, rect: { x, y, w: 0, h: 0 }, block: block || 12 };
        drawOverlayContent();
        const ctx = drawingOverlay.getContext('2d');
        ctx.save(); ctx.strokeStyle = '#ffcc00'; ctx.lineWidth = 2; ctx.setLineDash([6, 4]); ctx.strokeRect(x, y, 1, 1); ctx.restore();
      }

      function drawMosaicMoving(e) {
        e.preventDefault(); e.stopPropagation();
        if (!isMosaicDrawing || !mosaicCurrent) return;
        const rect = drawingOverlay.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        mosaicCurrent.endX = x; mosaicCurrent.endY = y;
        const w = Math.abs(x - mosaicCurrent.startX);
        const h = Math.abs(y - mosaicCurrent.startY);
        const rx = Math.min(mosaicCurrent.startX, x);
        const ry = Math.min(mosaicCurrent.startY, y);
        mosaicCurrent.rect = { x: rx, y: ry, w, h };
        drawOverlayContent();
        const ctx = drawingOverlay.getContext('2d');
        ctx.save(); ctx.strokeStyle = '#ffcc00'; ctx.lineWidth = 2; ctx.setLineDash([6, 4]); ctx.strokeRect(rx, ry, w, h); ctx.restore();
      }

      function stopMosaic(e) {
        e?.preventDefault?.(); e?.stopPropagation?.();
        if (!isMosaicDrawing || !mosaicCurrent) return;
        isMosaicDrawing = false;
        const { rect, block } = mosaicCurrent;
        if (rect.w > 4 && rect.h > 4) mosaicItems.push({ id: crypto.randomUUID(), rect: { ...rect }, block, seq: ++editSeq });
        mosaicCurrent = null;
        drawOverlayContent();
      }

      function drawMosaicOverlay(ctx) {
        if (!staticImage || staticImage.naturalWidth === 0) return;
        const ow = staticImage.clientWidth, oh = staticImage.clientHeight;
        const scaleX = staticImage.naturalWidth / ow;
        const scaleY = staticImage.naturalHeight / oh;
        mosaicItems.forEach(mz => {
          const { x, y, w, h } = mz.rect;
          if (w <= 0 || h <= 0) return;
          // 重繪很頻繁（每次滑鼠移動），只有位置、大小、格子或底圖改變時才重算縮小圖
          const key = `${x},${y},${w},${h},${mz.block},${ow},${oh},${staticImage.src}`;
          if (mz.cacheKey !== key) {
            const sx = Math.max(0, Math.round(x * scaleX));
            const sy = Math.max(0, Math.round(y * scaleY));
            const sw = Math.max(1, Math.round(w * scaleX));
            const sh = Math.max(1, Math.round(h * scaleY));
            const off = document.createElement('canvas');
            off.width = Math.max(1, Math.floor(sw / mz.block));
            off.height = Math.max(1, Math.floor(sh / mz.block));
            off.getContext('2d').drawImage(staticImage, sx, sy, sw, sh, 0, 0, off.width, off.height);
            mz.cacheKey = key;
            mz.cacheCanvas = off;
          }
          const off = mz.cacheCanvas;
          ctx.save();
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(off, 0, 0, off.width, off.height, x, y, w, h);
          ctx.restore();
        });
      }

      function applyMosaicOnFinal(ctxFinal) {
        if (!mosaicItems.length) return;
        const c = ctxFinal.canvas;
        const finalW = c.width, finalH = c.height;
        const displayW = staticImage.clientWidth || finalW;
        const displayH = staticImage.clientHeight || finalH;
        const scaleX = finalW / displayW, scaleY = finalH / displayH;

        mosaicItems.forEach(mz => {
          const { x, y, w, h } = mz.rect;
          const fx = Math.round(x * scaleX);
          const fy = Math.round(y * scaleY);
          const fw = Math.max(1, Math.round(w * scaleX));
          const fh = Math.max(1, Math.round(h * scaleY));
          const tmp = document.createElement('canvas'); tmp.width = fw; tmp.height = fh;
          const tctx = tmp.getContext('2d'); tctx.drawImage(c, fx, fy, fw, fh, 0, 0, fw, fh);
          const small = document.createElement('canvas');
          small.width = Math.max(1, Math.floor(fw / mz.block));
          small.height = Math.max(1, Math.floor(fh / mz.block));
          const sctx = small.getContext('2d');
          sctx.drawImage(tmp, 0, 0, fw, fh, 0, 0, small.width, small.height);
          ctxFinal.save();
          ctxFinal.imageSmoothingEnabled = false;
          ctxFinal.drawImage(small, 0, 0, small.width, small.height, fx, fy, fw, fh);
          ctxFinal.restore();
        });
      }

      /* ===== Final Image Generation ===== */
      function generateReportImage() {
        if (!staticImage?.src || staticImage.naturalWidth === 0) return;
        finalCanvas.width = staticImage.naturalWidth;
        finalCanvas.height = staticImage.naturalHeight;
        const ctx = finalCanvas.getContext('2d');
        // Base frame：沿用擷取縮圖當下凍結的畫面，而非即時 video 目前畫面
        ctx.drawImage(staticImage, 0, 0, finalCanvas.width, finalCanvas.height);
        // Mosaic on final
        applyMosaicOnFinal(ctx);
        // Shapes
        drawAllUserShapes(ctx, finalCanvas.width, finalCanvas.height, false);
        // Plate
        drawPlateOnCanvas(ctx, finalCanvas.width, finalCanvas.height, false);
        // Text
        if (textItems.length) {
          const displayW = staticImage.clientWidth || finalCanvas.width;
          const displayH = staticImage.clientHeight || finalCanvas.height;
          const scaleX = finalCanvas.width / displayW, scaleY = finalCanvas.height / displayH;
          ctx.save();
          textItems.forEach(t => {
            const sizeMatch = (t.font || '').match(/(\d+)px/i);
            const baseSize = sizeMatch ? Number(sizeMatch[1]) : 18;
            const scaled = Math.max(8, Math.round(baseSize * ((scaleX + scaleY) / 2)));
            const fontFamily = (t.font || `bold ${baseSize}px sans-serif`).replace(/\d+px/i, `${scaled}px`);
            const fx = Math.round(t.x * scaleX);
            const fy = Math.round(t.y * scaleY);
            ctx.font = fontFamily;
            ctx.textAlign = t.align || 'left';
            ctx.textBaseline = t.baseline || 'alphabetic';
            if (t.stroke) { ctx.strokeStyle = t.stroke; ctx.lineWidth = 2; ctx.strokeText(t.text, fx, fy); }
            ctx.fillStyle = t.fill || '#ff2d55';
            ctx.fillText(t.text, fx, fy);
          });
          ctx.restore();
        }
        // 以 Blob URL 保存（base64 字串多佔約 1/3 記憶體），移除時釋放
        finalCanvas.toBlob((blob) => {
          if (blob) pushGeneratedItem(URL.createObjectURL(blob));
        }, 'image/jpeg', 0.92);
      }

      /* ===== Preview ===== */
      function showPreview(url) {
        if (!previewLayer) {
          previewLayer = document.createElement('div');
          Object.assign(previewLayer.style, {
            position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
            maxWidth: '90vw', maxHeight: '90vh', boxShadow: '0 5px 15px rgba(0,0,0,.3)',
            border: '1px solid var(--border)', zIndex: '9999', display: 'none', background: '#0e0f12',
            padding: '8px', borderRadius: '8px'
          });
          const img = document.createElement('img'); img.style.maxWidth = '100%'; img.style.maxHeight = '80vh'; img.style.borderRadius = '4px';
          previewLayer.appendChild(img);
          document.body.appendChild(previewLayer);
          previewLayer.addEventListener('click', hidePreview);
        }
        const img = previewLayer.querySelector('img'); img.src = url;
        previewLayer.style.display = 'block';
      }

      function hidePreview() { if (previewLayer) previewLayer.style.display = 'none'; }

      /* ===== Exports ===== */
      return { init, loadSnapshot, isReady };
    })();
}
