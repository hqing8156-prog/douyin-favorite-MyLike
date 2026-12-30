(() => {
  // 探针 9：在小号独立 profile（douyin-probe-2）里验证写操作。
  // 设计原则：每一步都「写 → 重新读回 → 校验」，尽量可逆，并在最后清理自己创建的收藏夹；
  // 唯一不可逆的一步（unlike）放到最后。每步结束都会写 window.__mylikeProbe 供 Rust 轮询。
  const out = (window.__mylikeProbe = { running: true, startedAt: Date.now(), steps: [] });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const TEST_FOLDER = 'rs-probe-w';
  // 重命名目标用纯中文名：实测 "rs-probe-w2" 这类纯英文名返回 3002184 操作失败
  const RENAMED_FOLDER = '整理夹二';

  const baseParams = () =>
    new URLSearchParams({
      device_platform: 'webapp',
      aid: '6383',
      channel: 'channel_pc_web',
      version_code: '290100',
      version_name: '29.1.0',
      update_version_code: '170400',
      cookie_enabled: 'true',
      platform: 'PC'
    });

  const addFingerprint = (p) => {
    p.set('pc_client_type', '1');
    p.set('browser_language', navigator.language);
    p.set('browser_platform', navigator.platform);
    p.set('browser_online', String(navigator.onLine));
    if (navigator.hardwareConcurrency) p.set('cpu_core_num', String(navigator.hardwareConcurrency));
    const chrome = navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1];
    if (chrome) {
      p.set('browser_name', 'Chrome');
      p.set('browser_version', chrome);
      p.set('engine_name', 'Blink');
      p.set('engine_version', chrome);
    }
    const os = /Windows/.test(navigator.userAgent)
      ? 'Windows'
      : /Macintosh/.test(navigator.userAgent)
        ? 'Mac OS'
        : /Linux/.test(navigator.userAgent)
          ? 'Linux'
          : '';
    if (os) p.set('os_name', os);
    if (typeof screen !== 'undefined') {
      p.set('screen_width', String(screen.width));
      p.set('screen_height', String(screen.height));
    }
    return os;
  };

  const addMsToken = (p) => {
    try {
      const token = document.cookie.match(/(?:^|;\s*)msToken=([^;]+)/)?.[1];
      if (token) {
        try {
          p.set('msToken', decodeURIComponent(token));
        } catch (_) {
          p.set('msToken', token);
        }
      }
    } catch (_) {}
  };

  // 与 collection_probe.js 相同的超时策略：fetch 与「放弃」竞速 + 自动重试一次，
  // Rust 侧超过 15s 会调 window.__mylikeProbeAbort() 强制结束当前请求。
  const request = async (url, opts, ms, attempts) => {
    const total = Math.max(1, attempts || 2);
    let last = null;
    for (let attempt = 1; attempt <= total; attempt++) {
      const controller = new AbortController();
      let giveUp;
      const abandoned = new Promise((_, reject) => {
        giveUp = reject;
      });
      const t0 = Date.now();
      let reason = null;
      const timer = setTimeout(() => {
        reason = 'JS_TIMER_ABORT';
        try {
          controller.abort();
        } catch (_) {}
        giveUp(new Error('JS_TIMER_ABORT'));
      }, ms);
      const hook = () => {
        reason = 'RUST_TIMEOUT_ABORT';
        try {
          controller.abort();
        } catch (_) {}
        giveUp(new Error('RUST_TIMEOUT_ABORT'));
      };
      window.__mylikeProbeAbort = hook;
      out.inFlight = { attempt, startedAt: t0, path: url.split('?')[0] };
      try {
        const fetched = fetch(url, {
          credentials: 'include',
          cache: 'no-store',
          ...opts,
          signal: controller.signal
        }).then(async (res) => ({ res, text: await res.text() }));
        const { res, text } = await Promise.race([fetched, abandoned]);
        out.inFlight = null;
        return { ok: res.ok, status: res.status, ms: Date.now() - t0, length: text.length, text, attempts: attempt };
      } catch (e) {
        out.inFlight = null;
        const errName = e && e.name ? String(e.name) : null;
        const errMsg = e && e.message ? String(e.message) : null;
        last = {
          ok: false,
          ms: Date.now() - t0,
          error: String(e),
          errorName: errMsg === 'JS_TIMER_ABORT' || errMsg === 'RUST_TIMEOUT_ABORT' ? errMsg : errName || reason || null,
          attempts: attempt
        };
        if (attempt < total) await sleep(400);
      } finally {
        clearTimeout(timer);
        if (window.__mylikeProbeAbort === hook) window.__mylikeProbeAbort = null;
      }
    }
    return last;
  };

  const parseJson = (r) => {
    try {
      return JSON.parse(r.text);
    } catch (_) {
      return null;
    }
  };

  const record = (name, detail) => {
    out[name] = detail;
    out.steps.push({
      name,
      ok: !!detail.ok,
      status: detail.status ?? null,
      statusCode: detail.statusCode ?? null,
      ms: detail.ms ?? null,
      verified: detail.verified ?? null,
      note: detail.note ?? null
    });
  };

  const run = async (name, fn) => {
    try {
      record(name, await fn());
    } catch (e) {
      record(name, { ok: false, error: String(e) });
    }
  };

  const LIKES_REFERRER = 'https://www.douyin.com/user/self?showTab=like';
  const COLLECTION_REFERRER = 'https://www.douyin.com/user/self?from_tab_name=main&showTab=favorite_collection';

  const writeResult = (r, extra) => {
    const d = r.ok ? parseJson(r) : null;
    return {
      ok: r.ok && r.status === 200 && !!d && d.status_code === 0,
      status: r.status ?? null,
      statusCode: d ? (d.status_code ?? null) : null,
      statusMsg: d ? (d.status_msg ?? null) : null,
      ms: r.ms,
      error: r.error ?? null,
      preview: d ? null : String(r.text || '').slice(0, 160),
      ...extra
    };
  };

  // ---- 读回校验用的 GET/POST ----
  const fetchDetail = async (id) => {
    const p = baseParams();
    p.set('aweme_id', id);
    p.set('from_tab_name', 'main');
    p.set('showTab', 'like');
    addMsToken(p);
    const r = await request('https://www.douyin.com/aweme/v1/web/aweme/detail/?' + p, { referrer: LIKES_REFERRER, headers: { accept: 'application/json, text/plain, */*' } }, 10000);
    const d = r.ok ? parseJson(r) : null;
    const a = d && d.aweme_detail ? d.aweme_detail : null;
    return {
      ok: r.ok,
      status: r.status ?? null,
      statusCode: d ? (d.status_code ?? null) : null,
      ms: r.ms,
      hasDetail: !!a,
      collectStat: a && a.collect_stat != null ? String(a.collect_stat) : null,
      userDigged: a && a.user_digged != null ? String(a.user_digged) : null,
      awemeType: a && a.aweme_type != null ? String(a.aweme_type) : null,
      desc: a ? String(a.desc || '').slice(0, 40) : null
    };
  };

  const fetchLikesIds = async () => {
    const p = baseParams();
    p.set('count', '20');
    p.set('max_cursor', '0');
    addFingerprint(p);
    addMsToken(p);
    const r = await request('https://www.douyin.com/aweme/v1/web/aweme/favorite/?' + p, { referrer: LIKES_REFERRER, headers: { accept: 'application/json, text/plain, */*' } }, 10000);
    const d = r.ok ? parseJson(r) : null;
    return {
      ok: r.ok,
      statusCode: d ? (d.status_code ?? null) : null,
      ms: r.ms,
      ids: d && Array.isArray(d.aweme_list) ? d.aweme_list.map((a) => String(a.aweme_id)) : [],
      hasMore: d ? (d.has_more ?? null) : null
    };
  };

  const fetchFavoriteIds = async () => {
    const p = baseParams();
    const os = addFingerprint(p);
    if (os) p.set('pc_libra_divert', os);
    p.set('publish_video_strategy_type', '2');
    addMsToken(p);
    const r = await request('https://www.douyin.com/aweme/v1/web/aweme/listcollection/?' + p, {
      method: 'POST',
      referrer: COLLECTION_REFERRER,
      headers: { accept: 'application/json, text/plain, */*', 'x-secsdk-csrf-token': 'DOWNGRADE', 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({ cursor: '0', count: '20' }).toString()
    }, 10000);
    const d = r.ok ? parseJson(r) : null;
    return {
      ok: r.ok,
      statusCode: d ? (d.status_code ?? null) : null,
      ms: r.ms,
      ids: d && Array.isArray(d.aweme_list) ? d.aweme_list.map((a) => String(a.aweme_id)) : []
    };
  };

  const fetchFolders = async () => {
    if (!out.secUid) return { ok: false, folders: [], statusCode: null, ms: 0 };
    const p = baseParams();
    p.set('sec_user_id', out.secUid);
    p.set('cursor', '0');
    p.set('count', '20');
    addFingerprint(p);
    addMsToken(p);
    const r = await request('https://www.douyin.com/aweme/v1/web/collects/list/?' + p, { referrer: COLLECTION_REFERRER, headers: { accept: 'application/json, text/plain, */*' } }, 10000);
    const d = r.ok ? parseJson(r) : null;
    const list = d && Array.isArray(d.collects_list) ? d.collects_list : [];
    return {
      ok: r.ok,
      statusCode: d ? (d.status_code ?? null) : null,
      ms: r.ms,
      folders: list.map((f) => ({
        // 收藏夹 id > 2^53，必须用字符串字段
        id: f && f.collects_id_str != null ? String(f.collects_id_str) : String((f && f.collects_id) || ''),
        name: String((f && (f.collects_name ?? f.name)) || '').slice(0, 60),
        status: f && f.status != null ? String(f.status) : null
      }))
    };
  };

  const fetchFolderItemIds = async (folderId) => {
    const p = baseParams();
    p.set('collects_id', folderId);
    p.set('cursor', '0');
    p.set('count', '20');
    addFingerprint(p);
    addMsToken(p);
    const r = await request('https://www.douyin.com/aweme/v1/web/collects/video/list/?' + p, { referrer: COLLECTION_REFERRER, headers: { accept: 'application/json, text/plain, */*' } }, 10000);
    const d = r.ok ? parseJson(r) : null;
    const list = d && Array.isArray(d.aweme_list) ? d.aweme_list : [];
    return {
      ok: r.ok,
      statusCode: d ? (d.status_code ?? null) : null,
      ms: r.ms,
      ids: list.map((a) => String(a.aweme_id))
    };
  };

  (async () => {
    try {
      out.readyState = document.readyState;
      out.href = location.href;
      out.visibility = document.visibilityState;

      // 1) 身份
      await run('self', async () => {
        const r = await request('https://www.douyin.com/aweme/v1/web/user/profile/self/?' + baseParams(), {}, 8000);
        const d = r.ok ? parseJson(r) : null;
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          statusCode: d ? (d.status_code ?? null) : null,
          statusMsg: d ? (d.status_msg ?? null) : null,
          ms: r.ms,
          error: r.error ?? null,
          nickname: d && d.user && d.user.nickname ? String(d.user.nickname) : null,
          secUid: d && d.user && d.user.sec_uid ? String(d.user.sec_uid) : null
        };
        detail.ok = detail.ok && detail.statusCode === 0 && !!detail.secUid;
        out.loggedIn = detail.ok;
        if (detail.secUid) out.secUid = detail.secUid;
        out.nickname = detail.nickname || null;
        return detail;
      });

      if (!out.loggedIn) {
        out.skippedReason = 'not-logged-in: 在 douyin-probe-2 窗口里扫码登录小号后重跑';
        out.running = false;
        out.finishedAt = Date.now();
        return;
      }

      // 2) 初始快照 + 选目标作品
      await run('snapshot', async () => {
        const likes = await fetchLikesIds();
        const favs = await fetchFavoriteIds();
        const folders = await fetchFolders();
        const ids = likes.ids || [];
        out.unlikeTarget = ids[0] || null;
        // 轮换选目标：同一作品短时间内反复 收藏/取消收藏 会被平台静默节流
        // （status_code=0 但 collect_stat 一直不变），所以每次用下一个不同的已喜欢作品。
        let lastUsed = '';
        try {
          lastUsed = localStorage.getItem('spike.lastCandidate') || '';
        } catch (_) {}
        const startAt = lastUsed ? ids.indexOf(lastUsed) : -1;
        const ordered = startAt >= 0 ? ids.slice(startAt + 1).concat(ids.slice(0, startAt + 1)) : ids;
        let candidate = null;
        let candidateDetail = null;
        let tried = 0;
        for (const id of ordered.slice(0, 8)) {
          tried++;
          const dt = await fetchDetail(id);
          if (dt.statusCode === 0 && dt.hasDetail && dt.collectStat === '0') {
            candidate = id;
            candidateDetail = dt;
            break;
          }
        }
        if (!candidate && ids.length) {
          candidate = ordered[0];
          candidateDetail = candidateDetail || (await fetchDetail(candidate));
        }
        if (candidate) {
          try {
            localStorage.setItem('spike.lastCandidate', candidate);
          } catch (_) {}
        }
        out.candidate = candidate;
        out.candidateType = candidateDetail && candidateDetail.awemeType != null ? candidateDetail.awemeType : '0';
        out.candidateCollectBefore = candidateDetail ? candidateDetail.collectStat : null;
        out.candidateLikedBefore = candidateDetail ? candidateDetail.userDigged : null;
        const ok = likes.statusCode === 0 && favs.statusCode === 0 && folders.statusCode === 0 && !!candidate;
        return {
          ok,
          likes: { statusCode: likes.statusCode, items: ids.length, ms: likes.ms },
          favorites: { statusCode: favs.statusCode, items: (favs.ids || []).length, ms: favs.ms },
          folders: { statusCode: folders.statusCode, count: (folders.folders || []).length, ms: folders.ms, existingTestFolder: (folders.folders || []).some((f) => f.name === TEST_FOLDER) },
          unlikeTarget: out.unlikeTarget,
          candidate,
          candidateType: out.candidateType,
          candidateCollectBefore: out.candidateCollectBefore,
          candidateLikedBefore: out.candidateLikedBefore,
          triedDetails: tried
        };
      });

      await sleep(600);

      // 3) 收藏作品 favoriteAdd（action=1）
      await run('favoriteAdd', async () => {
        const workId = out.candidate;
        if (!workId) return { ok: false, note: 'no candidate work' };
        const body = new URLSearchParams({ aweme_id: workId, action: '1', aweme_type: String(out.candidateType || '0') }).toString();
        const r = await request('https://www.douyin.com/aweme/v1/web/aweme/collect/?' + baseParams(), {
          method: 'POST',
          headers: { accept: 'application/json, text/plain, */*', 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body
        }, 10000);
        const detail = writeResult(r, { workId });
        // 平台状态最终一致：实测 collect 成功后在 detail 里可能要 >600ms 才反映，轮询最多 ~5s
        let after = await fetchDetail(workId);
        let tries = 1;
        while (detail.ok && after.collectStat !== '1' && tries < 8) {
          await sleep(600);
          after = await fetchDetail(workId);
          tries++;
        }
        detail.collectAfter = after.collectStat;
        detail.verifyTries = tries;
        detail.verified = detail.ok && after.collectStat === '1';
        detail.ok = detail.ok && detail.verified;
        return detail;
      });

      await sleep(600);

      // 4) 新建收藏夹 favoriteFolderCreate（action=1）
      await run('folderCreate', async () => {
        out.folderCreatedAt = Date.now();
        const p = baseParams();
        p.set('version_code', '230000');
        p.set('version_name', '23.0.0');
        p.set('action', '1');
        p.set('collects_name', TEST_FOLDER);
        p.set('secret', '0');
        const r = await request('https://www.douyin.com/aweme/v1/web/collects/maintain/?' + p, { method: 'POST', headers: { accept: 'application/json, text/plain, */*' } }, 10000);
        const d = r.ok ? parseJson(r) : null;
        const detail = writeResult(r, { name: TEST_FOLDER });
        const info = d && d.collects_info ? d.collects_info : null;
        if (info && info.collects_id_str != null) detail.collectsIdStr = String(info.collects_id_str);
        let after = await fetchFolders();
        let found = (after.folders || []).find((f) => f.name === TEST_FOLDER || (detail.collectsIdStr && f.id === detail.collectsIdStr));
        let tries = 1;
        while (!found && tries < 8) {
          await sleep(600);
          after = await fetchFolders();
          found = (after.folders || []).find((f) => f.name === TEST_FOLDER || (detail.collectsIdStr && f.id === detail.collectsIdStr));
          tries++;
        }
        detail.verifyTries = tries;
        if (found) {
          out.folderId = found.id;
          out.folderName = TEST_FOLDER;
          out.folderStatus = found.status;
          // 对齐原本地逻辑：parseFavoriteFolder 里 private = (status === '0')，folderSecret = private ? '1' : '0'
          out.folderSecret = found.status === '0' ? '1' : '0';
          detail.folderId = found.id;
          detail.folderStatus = found.status;
          detail.secretForRename = out.folderSecret;
          detail.verified = true;
        } else {
          detail.verified = false;
        }
        detail.ok = detail.ok && detail.verified;
        return detail;
      });

      await sleep(600);

      // 5) 移入收藏夹 favoriteFolderAdd（/collects/video/move/，to_collects_id）
      await run('folderAdd', async () => {
        if (!out.folderId) return { ok: false, note: 'no folder id from folderCreate' };
        if (!out.candidate) return { ok: false, note: 'no candidate work' };
        const p = baseParams();
        p.set('item_ids', out.candidate);
        p.set('item_type', '2');
        p.set('to_collects_id', out.folderId);
        p.set('collects_name', out.folderName || TEST_FOLDER);
        p.set('update_collects_sort', 'true');
        const r = await request('https://www.douyin.com/aweme/v1/web/collects/video/move/?' + p, { method: 'POST', headers: { accept: 'application/json, text/plain, */*' } }, 10000);
        const detail = writeResult(r, { folderId: out.folderId, workId: out.candidate });
        if (detail.ok) out.folderTouchedAt = Date.now();
        let after = await fetchFolderItemIds(out.folderId);
        let tries = 1;
        while (detail.ok && !(after.ok && after.ids.includes(out.candidate)) && tries < 8) {
          await sleep(600);
          after = await fetchFolderItemIds(out.folderId);
          tries++;
        }
        detail.folderItemsAfter = after.ids;
        detail.verifyTries = tries;
        detail.verified = detail.ok && after.ok && after.ids.includes(out.candidate);
        detail.ok = detail.ok && detail.verified;
        return detail;
      });

      await sleep(600);

      // 7) 移出收藏夹 favoriteFolderRemove（from_collects_id）
      await run('folderRemove', async () => {
        if (!out.folderId) return { ok: false, note: 'no folder id from folderCreate' };
        if (!out.candidate) return { ok: false, note: 'no candidate work' };
        const p = baseParams();
        p.set('item_ids', out.candidate);
        p.set('item_type', '2');
        p.set('from_collects_id', out.folderId);
        p.set('collects_name', out.folderName || TEST_FOLDER);
        const r = await request('https://www.douyin.com/aweme/v1/web/collects/video/move/?' + p, { method: 'POST', headers: { accept: 'application/json, text/plain, */*' } }, 10000);
        const detail = writeResult(r, { folderId: out.folderId, workId: out.candidate });
        if (detail.ok) out.folderTouchedAt = Date.now();
        let after = await fetchFolderItemIds(out.folderId);
        let tries = 1;
        while (detail.ok && !(after.ok && !after.ids.includes(out.candidate)) && tries < 8) {
          await sleep(600);
          after = await fetchFolderItemIds(out.folderId);
          tries++;
        }
        detail.folderItemsAfter = after.ids;
        detail.verifyTries = tries;
        detail.verified = detail.ok && after.ok && !after.ids.includes(out.candidate);
        detail.ok = detail.ok && detail.verified;
        return detail;
      });

      await sleep(600);

      // 6) 重命名收藏夹 favoriteFolderCreate（action=0）
      // 实测规则：收藏夹最后一次写入（新建/移入/移出）后约 30 秒内不允许改名，返回
      // 3002184 操作失败；提前改会失败，超过 30 秒后成功（"测试改名"曾命中 3009006 敏感词，
      // 也证明参数结构本身是对的）。原项目 response-policy.ts 同样识别 3002184 并提示等 30 秒。
      await run('folderRename', async () => {
        if (!out.folderId) return { ok: false, note: 'no folder id from folderCreate' };
        const lastTouch = Math.max(out.folderCreatedAt || 0, out.folderTouchedAt || 0);
        const wait = Math.max(0, 33000 - (Date.now() - lastTouch));
        if (wait > 0) await sleep(wait);
        const p = baseParams();
        p.set('version_code', '230000');
        p.set('version_name', '23.0.0');
        p.set('action', '0');
        p.set('collects_id', out.folderId);
        p.set('collects_name', RENAMED_FOLDER);
        p.set('secret', out.folderSecret || '0');
        const r = await request('https://www.douyin.com/aweme/v1/web/collects/maintain/?' + p, { method: 'POST', headers: { accept: 'application/json, text/plain, */*' } }, 10000);
        const detail = writeResult(r, { folderId: out.folderId, from: TEST_FOLDER, to: RENAMED_FOLDER, waitedMs: wait });
        let nameAfter = null;
        let tries = 0;
        for (; tries < 8; tries++) {
          await sleep(600);
          const after = await fetchFolders();
          const found = (after.folders || []).find((f) => f.id === out.folderId);
          nameAfter = found ? found.name : null;
          if (detail.ok && nameAfter === RENAMED_FOLDER) {
            tries++;
            break;
          }
        }
        detail.nameAfter = nameAfter;
        detail.verifyTries = tries;
        detail.verified = detail.ok && nameAfter === RENAMED_FOLDER;
        if (detail.verified) out.folderName = RENAMED_FOLDER;
        detail.ok = detail.ok && detail.verified;
        return detail;
      });

      await sleep(600);

      // 7) 删除新建的收藏夹 favoriteFolderCreate（action=2），清理测试数据
      await run('folderDelete', async () => {
        if (!out.folderId) return { ok: false, note: 'no folder id from folderCreate' };
        const p = baseParams();
        p.set('version_code', '230000');
        p.set('version_name', '23.0.0');
        p.set('action', '2');
        p.set('collects_id', out.folderId);
        const r = await request('https://www.douyin.com/aweme/v1/web/collects/maintain/?' + p, { method: 'POST', headers: { accept: 'application/json, text/plain, */*' } }, 10000);
        const d = r.ok ? parseJson(r) : null;
        // 平台有时对删除返回空响应/无解释的报文，最终以收藏夹列表里是否还在为准。
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          statusCode: d ? (d.status_code ?? null) : null,
          statusMsg: d ? (d.status_msg ?? null) : null,
          ms: r.ms,
          error: r.error ?? null,
          folderId: out.folderId,
          rawPreview: d ? null : String(r.text || '').slice(0, 120)
        };
        let stillListed = true;
        let tries = 0;
        for (; tries < 8; tries++) {
          await sleep(600);
          const after = await fetchFolders();
          stillListed = (after.folders || []).some((f) => f.id === out.folderId);
          if (after.ok && !stillListed) {
            tries++;
            break;
          }
        }
        detail.folderStillListed = stillListed;
        detail.verifyTries = tries;
        detail.verified = !stillListed;
        detail.ok = detail.ok && detail.verified;
        if (detail.verified) out.folderId = null;
        return detail;
      });

      await sleep(600);

      // 9) 取消收藏 favoriteRemove（action=0）
      await run('favoriteRemove', async () => {
        const workId = out.candidate;
        if (!workId) return { ok: false, note: 'no candidate work' };
        const body = new URLSearchParams({ aweme_id: workId, action: '0', aweme_type: String(out.candidateType || '0') }).toString();
        const r = await request('https://www.douyin.com/aweme/v1/web/aweme/collect/?' + baseParams(), {
          method: 'POST',
          headers: { accept: 'application/json, text/plain, */*', 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body
        }, 10000);
        const detail = writeResult(r, { workId });
        let after = await fetchDetail(workId);
        let tries = 1;
        while (detail.ok && after.collectStat !== '0' && tries < 8) {
          await sleep(600);
          after = await fetchDetail(workId);
          tries++;
        }
        detail.collectAfter = after.collectStat;
        detail.verifyTries = tries;
        detail.verified = detail.ok && after.collectStat === '0';
        detail.ok = detail.ok && detail.verified;
        return detail;
      });

      await sleep(600);

      // 10) 取消点赞 unlike（不可逆：这条作品会从小号喜欢列表消失，放最后）
      await run('unlike', async () => {
        if (window.__mylikeSkipUnlike) return { ok: false, note: 'skip unlike (MYLIKE_SPIKE_SKIP_UNLIKE=1)' };
        const workId = out.unlikeTarget;
        if (!workId) return { ok: false, note: 'no liked work to unlike' };
        const before = await fetchDetail(workId);
        if (before.userDigged !== '1') {
          return { ok: false, note: 'target not liked before unlike', userDiggedBefore: before.userDigged };
        }
        const body = new URLSearchParams({ aweme_id: workId, item_type: '0', type: '0' }).toString();
        const r = await request('https://www.douyin.com/aweme/v1/web/commit/item/digg/?' + baseParams(), {
          method: 'POST',
          headers: { accept: 'application/json, text/plain, */*', 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body
        }, 10000);
        const detail = writeResult(r, { workId, userDiggedBefore: before.userDigged });
        let after = await fetchDetail(workId);
        let likesAfter = await fetchLikesIds();
        let stillInPage1 = (likesAfter.ids || []).includes(workId);
        let tries = 1;
        while (detail.ok && (after.userDigged !== '0' || stillInPage1) && tries < 8) {
          await sleep(600);
          after = await fetchDetail(workId);
          likesAfter = await fetchLikesIds();
          stillInPage1 = (likesAfter.ids || []).includes(workId);
          tries++;
        }
        detail.userDiggedAfter = after.userDigged;
        detail.stillInLikesPage1 = stillInPage1;
        detail.verifyTries = tries;
        detail.verified = detail.ok && after.userDigged === '0' && !stillInPage1;
        detail.ok = detail.ok && detail.verified;
        return detail;
      });
    } catch (error) {
      out.error = String(error);
    }
    out.running = false;
    out.finishedAt = Date.now();
  })();
  return 'started';
})()
