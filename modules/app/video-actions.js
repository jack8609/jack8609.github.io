export function initializeVideoActions() {
  const { config, dom, modules, services, state, utils } = window.ViolationHelper;
  const {
    fileInput, fileInfo, preview, startRange, endRange, btnClip, btnDownloadFull, btnThumbnail,
    shotPreviewBox
  } = dom;
  const {
    errlog, fileToUint8Array, getBaseNameWithoutExt, getPlateFromInputs, inferInputName, log,
    revokeURL, setActionsEnabled, toast, triggerDownloadFromBlob
  } = utils;

  // 秒數轉 4 碼無分隔 MMSS（檔名不可用冒號）
  const formatSecondsAsMMSS = (seconds) => {
    const total = Math.max(0, Math.floor(seconds));
    const mm = Math.floor(total / 60) % 100;
    const ss = total % 60;
    return `${String(mm).padStart(2, '0')}${String(ss).padStart(2, '0')}`;
  };

  const buildOriginalBaseName = () => getBaseNameWithoutExt(state.video.selectedFileRaw?.name || '');

  // TS 視訊編碼 → MP4 容器的 tag
  const TS_CODEC_TAGS = { h264: 'avc1', avc: 'avc1', hevc: 'hvc1', h265: 'hvc1' };

    async function detectTsVideoCodec(ffmpeg, inName) {
      let videoCodec = null;
      const handler = ({ message }) => {
        // 典型行例如： "Video: hevc (Main) ..." / "Video: h264 (High) ..."
        const m = typeof message === 'string' && message.match(/Video:\s*([a-zA-Z0-9_]+)/);
        if (m) videoCodec = m[1].toLowerCase();
      };
      ffmpeg.on?.('log', handler);
      try {
        // 輕探測。-hide_banner 只為少點雜訊；失敗也沒關係（只需要 log）
        await ffmpeg.exec(['-hide_banner', '-i', inName]).catch(() => {});
      } finally {
        // 必須移除，否則每載入一支 TS 就多一個永久監聽器
        ffmpeg.off?.('log', handler);
      }
      return videoCodec; // 可能為 null（解析不到時）
    }

    // TS → MP4 容器重封裝（不重新編碼）。編碼不支援時丟出帶 unsupported 標記的錯誤。
    // 不論成功與否都清掉 FFmpeg 虛擬檔案，避免大檔留在記憶體。
    async function remuxTsToMp4(file) {
      const ffmpeg = await services.ffmpeg.ready();
      const inName = 'input.ts';
      const outName = 'automp4.mp4';
      try {
        await ffmpeg.writeFile(inName, await fileToUint8Array(file));
        const vCodec = await detectTsVideoCodec(ffmpeg, inName);
        const tag = TS_CODEC_TAGS[vCodec];
        if (!tag) {
          const error = new Error(`不支援的 TS 格式：${vCodec || '未知'}`);
          error.unsupported = true;
          throw error;
        }
        config.ffmpeg.remuxArgs[1] = inName;
        config.ffmpeg.remuxArgs[5] = tag;
        config.ffmpeg.remuxArgs[config.ffmpeg.remuxArgs.length - 1] = outName;
        log('偵測到 TS，執行快速轉換容器為 MP4…', config.ffmpeg.remuxArgs);
        await ffmpeg.exec(config.ffmpeg.remuxArgs);
        const data = await ffmpeg.readFile(outName);
        return new Blob([data.buffer], { type: 'video/mp4' });
      } finally {
        try { await ffmpeg.deleteFile?.(inName); } catch {}
        try { await ffmpeg.deleteFile?.(outName); } catch {}
      }
    }

    // ✅ 快照 URL 追蹤與釋放
    fileInput.onchange = async () => {
      const file = fileInput.files?.[0];
      // 清理快照 URL
      if (state.video.lastSnapshotURL) { URL.revokeObjectURL(state.video.lastSnapshotURL); state.video.lastSnapshotURL = null; }

      revokeURL(state.video.currentObjectURL);
      if (!(modules.editorLite?.isReady && modules.editorLite.isReady())) {
        shotPreviewBox.innerHTML = '<span class="hint">尚未擷取縮圖</span>';
      }

      // 換檔時先清空上一支影片並停用按鈕：新檔載入失敗時，不可讓按鈕繼續處理上一支影片
      Object.assign(state.video, {
        selectedFileRaw: null, playableBlob: null, playableName: '',
        autoMp4Blob: null, autoMp4Url: '', currentObjectURL: ''
      });
      setActionsEnabled(false);

      if (!file) {
        preview.removeAttribute('src'); preview.load();
        fileInfo.textContent = '請選擇影片（支援 .mp4 / .ts / .mov 等）';
        services.timeline.resetClipUI(0);
        return;
      }

      state.video.selectedFileRaw = file;
      const lower = (file.name || '').toLowerCase();
      const isTS = lower.endsWith('.ts');

      try {
        if (isTS) {
          if (!state.ffmpeg.isReady) fileInfo.textContent = `已選擇：${file.name}，等待 FFmpeg 載入完成後轉換格式…`;
          state.video.autoMp4Blob = await remuxTsToMp4(file);
          state.video.playableBlob = state.video.autoMp4Blob;
          state.video.playableName = 'input.mp4';
          state.video.autoMp4Url = URL.createObjectURL(state.video.autoMp4Blob);
          state.video.currentObjectURL = state.video.autoMp4Url;
          fileInfo.textContent = `已選擇：${file.name}(${(file.size/1024/1024).toFixed(2)} MB) | 自動重封裝為 MP4`;
        } else {
          // 非 TS 直接預覽
          state.video.playableBlob = file;
          state.video.playableName = inferInputName(file.name);
          state.video.currentObjectURL = URL.createObjectURL(file);
          fileInfo.textContent = `已選擇：${file.name}(${(file.size/1024/1024).toFixed(2)} MB)`;
        }
        preview.src = state.video.currentObjectURL;
        preview.load();
        setActionsEnabled(true);
      } catch (e) {
        preview.removeAttribute('src'); preview.load();
        services.timeline.resetClipUI(0);
        if (e?.unsupported) {
          fileInfo.textContent = e.message;
          return;
        }
        errlog('載入/轉檔失敗：', e?.message || e);
        alert('載入或自動轉檔失敗：' + (e?.message || e));
      }
    };

    /********** 功能 1：剪輯並輸出（不重編碼，-c copy）→ 直接下載 **********/
    btnClip.onclick = async () => {
      try {
        if (!state.video.playableBlob) { alert('請先選擇檔案'); return; }

        const s = parseFloat(startRange.value);
        const e = parseFloat(endRange.value);
        if (!isFinite(s) || !isFinite(e)) { alert('請設定開始與結束時間'); return; }
        if (e <= s) { alert('結束時間必須大於開始時間'); return; }

        const inName = state.video.playableName || 'input.mp4';
        const outName = 'clip.mp4';

        log('開始快速剪輯（無轉碼）…', { start: s, end: e, inName, outName });
        const ffmpeg = await services.ffmpeg.ready();
        await ffmpeg.writeFile(inName, await utils.fileToUint8Array(state.video.playableBlob));

        const ss = s.toFixed(2);
        const to = e.toFixed(2);
        // 精準（較慢）：-ss 在 -i 之後
        await ffmpeg.exec(['-i', inName, '-ss', ss, '-to', to, '-c', 'copy', outName]);

        const data = await ffmpeg.readFile(outName);
        const blob = new Blob([data.buffer], { type: 'video/mp4' });
        const plate = getPlateFromInputs();
        const downloadName = plate
          ? `${plate}_${formatSecondsAsMMSS(s)}_${formatSecondsAsMMSS(e)}.mp4`
          : `${buildOriginalBaseName()}_${formatSecondsAsMMSS(s)}_${formatSecondsAsMMSS(e)}.mp4`;
        triggerDownloadFromBlob(blob, downloadName);
        toast(`已下載剪輯檔 (${ss}s → ${to}s)`);
        log('剪輯完成並已觸發下載 ✅');
      } catch (e) {
        errlog('快速剪輯失敗：', e?.message || e);
        alert('剪輯失敗：' + (e?.message || e));
      } finally {
        // 清理暫存檔案
        // 只在 FFmpeg 已就緒時清理（載入失敗時 instance 為 null）
        try { await services.ffmpeg.instance?.deleteFile?.('clip.mp4'); } catch {}
        try {
          const inName = state.video.playableName || 'input.mp4';
          await services.ffmpeg.instance?.deleteFile?.(inName);
        } catch {}
      }
    };


    /********** 功能 2：下載完整轉檔 **********/
    btnDownloadFull.onclick = async () => {
      try {
        if (!state.video.selectedFileRaw) { alert("請先選擇檔案"); return; }

        const lower = (state.video.selectedFileRaw.name || '').toLowerCase();
        const isTS = lower.endsWith('.ts');
        const plate = getPlateFromInputs();
        const downloadName = plate ? `${plate}.mp4` : `${buildOriginalBaseName()}_converted.mp4`;

        if (isTS) {
          // 正常情況選檔時已轉好；沒有快取時重轉一次（會重新偵測編碼，不沿用上一次的 tag）
          const blob = state.video.autoMp4Blob || await remuxTsToMp4(state.video.selectedFileRaw);
          triggerDownloadFromBlob(blob, downloadName);
          toast('已下載自動轉檔 MP4');
          log('TS 自動轉檔完成，觸發下載', downloadName);
        } else {
          const inName = inferInputName(state.video.selectedFileRaw.name);
          const ffmpeg = await services.ffmpeg.ready();
          await ffmpeg.writeFile(inName, await utils.fileToUint8Array(state.video.selectedFileRaw));
          await ffmpeg.exec(['-i', inName, '-movflags', 'faststart', 'output.mp4']);
          const data = await ffmpeg.readFile('output.mp4');
          const blob = new Blob([data.buffer], { type: 'video/mp4' });
          triggerDownloadFromBlob(blob, downloadName);
          toast('已下載自動轉檔 MP4');
          log('完整轉檔完成並已觸發下載', downloadName);
          try { await ffmpeg.deleteFile?.(inName); } catch {}
          try { await ffmpeg.deleteFile?.('output.mp4'); } catch {}
        }
      } catch (e) {
        errlog('完整轉檔失敗：', e?.message || e);
        alert('完整轉檔失敗：' + (e?.message || e));
      }
    };

    /********** 功能 3：擷取縮圖 **********/
    btnThumbnail.onclick = async () => {
      try {
        if (!(modules.editorLite?.isReady && modules.editorLite.isReady())) {
          shotPreviewBox.innerHTML = '<span class="hint">擷取中…</span>';
        }
    
        if (!preview || !preview.videoWidth) {
          alert("影片尚未載入或沒有可用影格");
          shotPreviewBox.innerHTML = '<span class="hint">尚未擷取縮圖</span>';
          return;
        }
        await new Promise((resolve) => {
          if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
            let done = false;
            preview.requestVideoFrameCallback(() => { if (!done) { done = true; resolve(); } });
            if (preview.paused) { done = true; resolve(); }
          } else {
            requestAnimationFrame(() => resolve());
          }
        });
        const w = preview.videoWidth;
        const h = preview.videoHeight;
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d');
        const t = preview.currentTime;
        const ss = isFinite(t) ? t.toFixed(2) : '0';
    
        if ('createImageBitmap' in window) {
          try {
            const bmp = await createImageBitmap(preview);
            ctx.drawImage(bmp, 0, 0, w, h);
            bmp.close?.();
          } catch {
            ctx.drawImage(preview, 0, 0, w, h);
          }
        } else {
          ctx.drawImage(preview, 0, 0, w, h);
        }
    
        const blob = await new Promise((resolve, reject) =>
          canvas.toBlob(b => b ? resolve(b) : reject(new Error('toBlob 失敗')), 'image/png', 0.92)
        );
        const url = URL.createObjectURL(blob);

        // 釋放上一張快照 URL
        if (state.video.lastSnapshotURL && state.video.lastSnapshotURL !== url) {
          URL.revokeObjectURL(state.video.lastSnapshotURL);
        }
        state.video.lastSnapshotURL = url;

        // 顯示到你保留的 #shotPreview（不新增任何外部節點/屬性）
        if (!(modules.editorLite?.isReady && modules.editorLite.isReady())) {
          shotPreviewBox.innerHTML = '';
          const img = document.createElement('img');
          img.src = url;
          img.alt = `縮圖（${ss}s）`;
          img.loading = 'lazy';
          img.decoding = 'async';
          shotPreviewBox.appendChild(img);
        }
        toast(`已擷取縮圖（${ss}s）`);
        log('Canvas 擷取完成 ✅', { currentTime: ss, width: w, height: h });

        // 初始化或僅換底圖（避免重建 UI 造成狀態不同步）
        if (modules.editorLite?.isReady && modules.editorLite.isReady()) {
          // 已經初始化過僅換底圖
          modules.editorLite.loadSnapshot(url, { time: isFinite(t) ? t : null });
        } else {
          // 第一次初始化
          modules.editorLite.init(shotPreviewBox, { videoEl: preview, snapshotURL: url, time: isFinite(t) ? t : null });
        }
      } catch (e) {
        shotPreviewBox.innerHTML = '<span class="hint">尚未擷取縮圖</span>';
        errlog('擷取縮圖失敗：', e?.message || e);
        alert('擷取縮圖失敗：' + (e?.message || e));
      }
    };


}
