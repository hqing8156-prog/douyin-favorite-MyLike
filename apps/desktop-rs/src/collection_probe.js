(() => {
  // 探针 6：只读地跑通收藏/收藏夹/合集/详情/评论，以及连续分页（风控观察）。
  // 与 likes_probe.js 相同的约定：同步返回 'started'，结果写到 window.__mylikeProbe 供 Rust 轮询。
  const out = (window.__mylikeProbe = { running: true, startedAt: Date.now(), steps: [] });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  // 与 page-request.ts 对齐的浏览器指纹参数（值都取自当前 WebView2 会话）。
  const addFingerprint = (p) => {
    p.set('pc_client_type', '1');
    p.set('browser_language', navigator.language);
    p.set('browser_platform', navigator.platform);
    p.set('browser_online', String(navigator.onLine));
    if (navigator.hardwareConcurrency) {
      p.set('cpu_core_num', String(navigator.hardwareConcurrency));
    }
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

  // 页面内 setTimeout 的 abort 可能失效/延迟（实测 commentReplies 偶发 81.6s 才抛 AbortError），
  // 所以这里改成：fetch 与「放弃」竞速；放弃由页面内定时器或 Rust 侧 eval 调 __mylikeProbeAbort 触发，
  // 即使底层 fetch 被页面 SDK 卡住不 settle，也能立刻结束当前步骤，避免整条探针被堵死。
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
      out.inFlight = {
        attempt,
        startedAt: t0,
        visibility: document.visibilityState,
        hidden: !!document.hidden,
        path: url.split('?')[0]
      };
      try {
        const fetched = fetch(url, {
          credentials: 'include',
          cache: 'no-store',
          ...opts,
          signal: controller.signal
        }).then(async (res) => ({ res, text: await res.text() }));
        const { res, text } = await Promise.race([fetched, abandoned]);
        out.inFlight = null;
        return {
          ok: res.ok,
          status: res.status,
          ms: Date.now() - t0,
          length: text.length,
          text,
          attempts: attempt
        };
      } catch (e) {
        out.inFlight = null;
        const errName = e && e.name ? String(e.name) : null;
        const errMsg = e && e.message ? String(e.message) : null;
        last = {
          ok: false,
          ms: Date.now() - t0,
          error: String(e),
          errorName:
            errMsg === 'JS_TIMER_ABORT' || errMsg === 'RUST_TIMEOUT_ABORT'
              ? errMsg
              : errName || reason || null,
          attempts: attempt
        };
        if (reason) out.abortReasons = [...(out.abortReasons || []), { attempt, reason, ms: last.ms, path: url.split('?')[0] }];
        if (attempt < total) await sleep(500);
      } finally {
        clearTimeout(timer);
        if (window.__mylikeProbeAbort === hook) window.__mylikeProbeAbort = null;
      }
    }
    return last;
  };

  // 风控/验证信号：与 apps/desktop/src/main/douyin/page-state.ts 的 inspectPageState 同源。
  // 只承认可见的滑块/验证控件，隐藏模板、脚本、文案、verifyFp 参数都不算。
  const riskSignals = () => {
    const challengeText =
      /拖动滑块|滑动.{0,12}(?:验证|拼图)|完成安全验证|请完成验证|安全验证|旋转.{0,12}(?:图片|验证)|slider captcha|security verification/i;
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      if (
        !(
          rect.width >= 30 &&
          rect.height >= 15 &&
          rect.bottom > 0 &&
          rect.right > 0 &&
          rect.top < innerHeight &&
          rect.left < innerWidth
        )
      ) {
        return false;
      }
      if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      try {
        if (element.checkVisibility && !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
          return false;
        }
      } catch (_) {}
      return true;
    };
    const isWidget = (element) => {
      if (!visible(element)) return false;
      if (element.matches && element.matches('input, button, label, select, textarea')) return false;
      try {
        return (
          element.matches('iframe[src*="/captcha"], iframe[src*="/verify"]') ||
          /secsdk[-_]captcha|captcha[-_]verify|verify[-_]captcha/i.test(
            (element.id || '') + ' ' + (typeof element.className === 'string' ? element.className : '')
          ) ||
          challengeText.test(element.textContent || '') ||
          !!element.querySelector('[class*="captcha-slider"], [class*="captcha_slider"], [role="slider"]')
        );
      } catch (_) {
        return false;
      }
    };
    const describe = (el) => ({
      tag: el.tagName ? String(el.tagName).toLowerCase() : null,
      id: el.id ? String(el.id).slice(0, 60) : null,
      cls:
        typeof el.className === 'string' && el.className
          ? el.className.slice(0, 80)
          : null
    });
    let widgets = [];
    let dialogs = [];
    try {
      widgets = Array.from(
        document.querySelectorAll(
          '[id*="captcha" i], [class*="captcha" i], iframe[src*="/captcha"], iframe[src*="/verify"], [data-testid*="captcha"]'
        )
      );
    } catch (_) {}
    try {
      dialogs = Array.from(document.querySelectorAll('[role="dialog"], [id*="verify"], [class*="verify"]'));
    } catch (_) {}
    const matchedWidgets = widgets.filter(isWidget);
    const matchedDialogs = dialogs.filter((el) => visible(el) && challengeText.test(el.textContent || ''));
    const challengeUrl = /(?:^|[/_-])(?:captcha|verify|verification)(?:$|[/_-])/i.test(location.pathname);
    return {
      href: location.href,
      captcha: challengeUrl || matchedWidgets.length > 0 || matchedDialogs.length > 0,
      challengeUrl,
      matchedWidgets: matchedWidgets.slice(0, 3).map(describe),
      matchedDialogs: matchedDialogs.slice(0, 3).map(describe),
      hiddenWidgetCandidates: widgets.length,
      hiddenDialogCandidates: dialogs.length
    };
  };

  const parseJson = (r) => {
    try {
      return JSON.parse(r.text);
    } catch (e) {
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
      note: detail.note ?? null
    });
  };

  const run = async (name, fn) => {
    try {
      const detail = await fn();
      record(name, detail);
    } catch (e) {
      record(name, { ok: false, error: String(e) });
    }
  };

  const COLLECTION_REFERRER =
    'https://www.douyin.com/user/self?from_tab_name=main&showTab=favorite_collection';
  const LIKES_REFERRER = 'https://www.douyin.com/user/self?showTab=like';

  (async () => {
    try {
      out.readyState = document.readyState;
      out.href = location.href;
      out.riskBefore = riskSignals();

      // 1) 身份：拿到 sec_user_id 给收藏夹接口用。
      await run('self', async () => {
        const r = await request(
          'https://www.douyin.com/aweme/v1/web/user/profile/self/?' + baseParams(),
          {},
          8000
        );
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          ms: r.ms,
          length: r.length ?? null,
          error: r.error ?? null
        };
        const d = r.ok ? parseJson(r) : null;
        if (d) {
          detail.statusCode = d.status_code ?? null;
          detail.statusMsg = d.status_msg ?? null;
          detail.nickname = d.user && d.user.nickname ? String(d.user.nickname) : null;
          detail.secUid = d.user && d.user.sec_uid ? String(d.user.sec_uid) : null;
        }
        if (detail.secUid) out.secUid = detail.secUid;
        return detail;
      });

      // 2) 喜欢列表连续 3 页：验证分页推进与风控表现（只读）。
      await run('likesPages', async () => {
        const pages = [];
        const seen = new Set();
        let cursor = '0';
        let duplicates = 0;
        for (let i = 0; i < 3; i++) {
          if (i > 0) await sleep(900);
          const p = baseParams();
          p.set('count', '20');
          p.set('max_cursor', cursor);
          addFingerprint(p);
          addMsToken(p);
          const r = await request(
            'https://www.douyin.com/aweme/v1/web/aweme/favorite/?' + p,
            { referrer: LIKES_REFERRER, headers: { accept: 'application/json, text/plain, */*' } },
            10000
          );
          const page = {
            page: i + 1,
            status: r.status ?? null,
            ms: r.ms,
            length: r.length ?? null,
            error: r.error ?? null
          };
          const d = r.ok ? parseJson(r) : null;
          if (d) {
            page.statusCode = d.status_code ?? null;
            page.statusMsg = d.status_msg ?? null;
            const list = Array.isArray(d.aweme_list) ? d.aweme_list : [];
            page.items = list.length;
            page.hasMore = d.has_more ?? null;
            page.cursor = d.max_cursor != null ? String(d.max_cursor) : null;
            for (const a of list) {
              const id = a && a.aweme_id != null ? String(a.aweme_id) : null;
              if (!id) continue;
              if (seen.has(id)) duplicates++;
              else seen.add(id);
            }
            page.uniqueTotal = seen.size;
            if (!out.sampleWorkId && list.length) {
              const first = list[0];
              out.sampleWorkId = String(first.aweme_id);
              out.sampleDesc = String(first.desc || '').slice(0, 60);
            }
            if (d.max_cursor != null) cursor = String(d.max_cursor);
          } else if (r.ok) {
            page.parseError = true;
          }
          pages.push(page);
          if (!d || !r.ok || d.has_more !== 1) break;
        }
        const ok =
          pages.length > 0 &&
          pages.every((p) => p.status === 200 && p.statusCode === 0) &&
          (pages.length < 2 || duplicates === 0);
        return { ok, pages, duplicates, uniqueTotal: seen.size };
      });

      await sleep(600);

      // 3) 收藏列表（POST + x-secsdk-csrf-token: DOWNGRADE）。
      await run('favorites', async () => {
        const p = baseParams();
        const os = addFingerprint(p);
        if (os) p.set('pc_libra_divert', os);
        p.set('publish_video_strategy_type', '2');
        addMsToken(p);
        const r = await request(
          'https://www.douyin.com/aweme/v1/web/aweme/listcollection/?' + p,
          {
            method: 'POST',
            referrer: COLLECTION_REFERRER,
            headers: {
              accept: 'application/json, text/plain, */*',
              'x-secsdk-csrf-token': 'DOWNGRADE',
              'content-type': 'application/x-www-form-urlencoded;charset=UTF-8'
            },
            body: new URLSearchParams({ cursor: '0', count: '20' }).toString()
          },
          10000
        );
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          ms: r.ms,
          length: r.length ?? null,
          error: r.error ?? null
        };
        const d = r.ok ? parseJson(r) : null;
        if (d) {
          detail.statusCode = d.status_code ?? null;
          detail.statusMsg = d.status_msg ?? null;
          const list = Array.isArray(d.aweme_list) ? d.aweme_list : [];
          detail.items = list.length;
          detail.hasMore = d.has_more ?? null;
          detail.cursor = d.cursor != null ? String(d.cursor) : d.max_cursor != null ? String(d.max_cursor) : null;
          detail.sample = list.slice(0, 2).map((a) => ({
            id: a && a.aweme_id != null ? String(a.aweme_id) : null,
            desc: String((a && a.desc) || '').slice(0, 40),
            author: a && a.author && a.author.nickname ? String(a.author.nickname).slice(0, 24) : null
          }));
        }
        return detail;
      });

      await sleep(600);

      // 4) 收藏夹列表。
      await run('folders', async () => {
        if (!out.secUid) return { ok: false, note: 'no sec_uid from self' };
        const p = baseParams();
        p.set('sec_user_id', out.secUid);
        p.set('cursor', '0');
        p.set('count', '20');
        addFingerprint(p);
        addMsToken(p);
        const r = await request(
          'https://www.douyin.com/aweme/v1/web/collects/list/?' + p,
          { referrer: COLLECTION_REFERRER, headers: { accept: 'application/json, text/plain, */*' } },
          10000
        );
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          ms: r.ms,
          length: r.length ?? null,
          error: r.error ?? null
        };
        const d = r.ok ? parseJson(r) : null;
        if (d) {
          detail.statusCode = d.status_code ?? null;
          detail.statusMsg = d.status_msg ?? null;
          const list = Array.isArray(d.collects_list) ? d.collects_list : [];
          detail.folders = list.length;
          detail.hasMore = d.has_more ?? null;
          detail.cursor = d.cursor != null ? String(d.cursor) : d.max_cursor != null ? String(d.max_cursor) : null;
          detail.sample = list.slice(0, 3).map((f) => ({
            id: f && f.collects_id != null ? String(f.collects_id) : null,
            idStr: f && f.collects_id_str != null ? String(f.collects_id_str) : null,
            name: String((f && (f.collects_name ?? f.name)) || '').slice(0, 40),
            count: f && f.total != null ? f.total : null
          }));
          // 收藏夹 id 超过 2^53，JSON number 会丢精度（如 ...000）。和 parseFavoriteFolder 一样优先用 collects_id_str。
          const first = list[0];
          if (first) {
            if (first.collects_id_str != null) {
              out.folderId = String(first.collects_id_str);
              out.folderIdSource = 'collects_id_str';
              detail.precisionLoss = String(first.collects_id ?? '') !== out.folderId;
            } else if (first.collects_id != null) {
              out.folderId = String(first.collects_id);
              out.folderIdSource = 'collects_id';
            }
          }
        }
        return detail;
      });

      await sleep(600);

      // 5) 收藏夹内容。
      await run('folderItems', async () => {
        if (!out.folderId) return { ok: false, note: 'no folder id from folders' };
        const p = baseParams();
        p.set('collects_id', out.folderId);
        p.set('cursor', '0');
        p.set('count', '20');
        addFingerprint(p);
        addMsToken(p);
        const r = await request(
          'https://www.douyin.com/aweme/v1/web/collects/video/list/?' + p,
          { referrer: COLLECTION_REFERRER, headers: { accept: 'application/json, text/plain, */*' } },
          10000
        );
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          ms: r.ms,
          length: r.length ?? null,
          error: r.error ?? null,
          folderId: out.folderId
        };
        const d = r.ok ? parseJson(r) : null;
        if (d) {
          detail.statusCode = d.status_code ?? null;
          detail.statusMsg = d.status_msg ?? null;
          const list = Array.isArray(d.aweme_list) ? d.aweme_list : Array.isArray(d.collects_list) ? d.collects_list : [];
          detail.items = list.length;
          detail.hasMore = d.has_more ?? null;
          detail.cursor = d.cursor != null ? String(d.cursor) : d.max_cursor != null ? String(d.max_cursor) : null;
        }
        return detail;
      });

      await sleep(600);

      // 6) 收藏合集列表。
      await run('mixList', async () => {
        const p = baseParams();
        p.set('cursor', '0');
        p.set('count', '20');
        addFingerprint(p);
        addMsToken(p);
        const r = await request(
          'https://www.douyin.com/aweme/v1/web/mix/listcollection/?' + p,
          { referrer: COLLECTION_REFERRER, headers: { accept: 'application/json, text/plain, */*' } },
          10000
        );
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          ms: r.ms,
          length: r.length ?? null,
          error: r.error ?? null
        };
        const d = r.ok ? parseJson(r) : null;
        if (d) {
          detail.statusCode = d.status_code ?? null;
          detail.statusMsg = d.status_msg ?? null;
          const list = Array.isArray(d.mix_infos) ? d.mix_infos : [];
          detail.mixes = list.length;
          detail.hasMore = d.has_more ?? null;
          detail.cursor = d.cursor != null ? String(d.cursor) : d.max_cursor != null ? String(d.max_cursor) : null;
          detail.sample = list.slice(0, 2).map((m) => ({
            id: m && m.mix_id != null ? String(m.mix_id) : null,
            name: String((m && (m.mix_name ?? m.name ?? m.title)) || '').slice(0, 40),
            episodes: m && m.statis && m.statis.updated_to_episode != null ? m.statis.updated_to_episode : null
          }));
          const first = list[0];
          if (first && first.mix_id != null) {
            out.mixId = String(first.mix_id);
            out.mixIdJsonType = typeof first.mix_id;
          }
        }
        return detail;
      });

      await sleep(600);

      // 6b) 收藏合集内容（mixItems）：取 mixList 的第一个 mix_id。
      await run('mixItems', async () => {
        if (!out.mixId) return { ok: false, note: 'no mix id from mixList' };
        const p = baseParams();
        p.set('mix_id', out.mixId);
        p.set('cursor', '0');
        p.set('count', '20');
        addFingerprint(p);
        addMsToken(p);
        const r = await request(
          'https://www.douyin.com/aweme/v1/web/mix/aweme/?' + p,
          { referrer: 'https://www.douyin.com/', headers: { accept: 'application/json, text/plain, */*' } },
          10000
        );
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          ms: r.ms,
          length: r.length ?? null,
          error: r.error ?? null,
          mixId: out.mixId
        };
        const d = r.ok ? parseJson(r) : null;
        if (d) {
          detail.statusCode = d.status_code ?? null;
          detail.statusMsg = d.status_msg ?? null;
          const list = Array.isArray(d.aweme_list) ? d.aweme_list : [];
          detail.items = list.length;
          detail.hasMore = d.has_more ?? null;
          detail.cursor = d.cursor != null ? String(d.cursor) : d.max_cursor != null ? String(d.max_cursor) : null;
          const info = d.mix_info && typeof d.mix_info === 'object' ? d.mix_info : null;
          if (info) {
            detail.mixInfoId = info.mix_id != null ? String(info.mix_id) : null;
            detail.mixInfoMatches = detail.mixInfoId === null || detail.mixInfoId === out.mixId;
            detail.mixName = String(info.mix_name ?? info.name ?? info.title ?? '').slice(0, 40);
          }
          detail.sample = list.slice(0, 2).map((a) => ({
            id: a && a.aweme_id != null ? String(a.aweme_id) : null,
            desc: String((a && a.desc) || '').slice(0, 40),
            author: a && a.author && a.author.nickname ? String(a.author.nickname).slice(0, 24) : null
          }));
        }
        return detail;
      });

      await sleep(600);

      // 7) 作品详情（取喜欢列表第一条作品）。
      await run('detail', async () => {
        if (!out.sampleWorkId) return { ok: false, note: 'no sample work id' };
        const p = baseParams();
        p.set('aweme_id', out.sampleWorkId);
        p.set('from_tab_name', 'main');
        p.set('showTab', 'like');
        addMsToken(p);
        const r = await request(
          'https://www.douyin.com/aweme/v1/web/aweme/detail/?' + p,
          { referrer: LIKES_REFERRER, headers: { accept: 'application/json, text/plain, */*' } },
          10000
        );
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          ms: r.ms,
          length: r.length ?? null,
          error: r.error ?? null,
          awemeId: out.sampleWorkId
        };
        const d = r.ok ? parseJson(r) : null;
        if (d) {
          detail.statusCode = d.status_code ?? null;
          detail.statusMsg = d.status_msg ?? null;
          const a = d.aweme_detail;
          detail.hasDetail = !!(a && typeof a === 'object');
          if (a) {
            detail.desc = String(a.desc || '').slice(0, 40);
            detail.awemeType = a.aweme_type ?? null;
            detail.awemeIdMatches = String(a.aweme_id ?? '') === out.sampleWorkId;
            detail.hasVideo = !!a.video;
            detail.images = Array.isArray(a.images) ? a.images.length : 0;
            // 弹幕接口需要的 token 与时长，都从 detail 响应里取（对应 parse.ts 的 danmakuInfo）。
            const token = typeof a.authentication_token === 'string' ? a.authentication_token.trim() : '';
            const control = a.danmaku_control && typeof a.danmaku_control === 'object' ? a.danmaku_control : null;
            const video = a.video && typeof a.video === 'object' ? a.video : null;
            const duration = video && Number.isFinite(video.duration) ? video.duration : null;
            detail.danmakuToken = token ? true : false;
            detail.danmakuCount = control && control.danmaku_cnt != null ? control.danmaku_cnt : null;
            detail.durationMs = duration;
            if (token) out.danmakuToken = token;
            if (duration) out.videoDurationMs = duration;
          }
        }
        return detail;
      });

      await sleep(600);

      // 8) 评论首页。
      await run('comments', async () => {
        if (!out.sampleWorkId) return { ok: false, note: 'no sample work id' };
        const p = baseParams();
        p.set('aweme_id', out.sampleWorkId);
        p.set('cursor', '0');
        p.set('count', '20');
        p.set('item_type', '0');
        p.set('insert_ids', '');
        p.set('rcFT', '');
        addFingerprint(p);
        addMsToken(p);
        const r = await request(
          'https://www.douyin.com/aweme/v1/web/comment/list/?' + p,
          {
            referrer: 'https://www.douyin.com/video/' + out.sampleWorkId,
            headers: { accept: 'application/json, text/plain, */*' }
          },
          10000
        );
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          ms: r.ms,
          length: r.length ?? null,
          error: r.error ?? null
        };
        const d = r.ok ? parseJson(r) : null;
        if (d) {
          detail.statusCode = d.status_code ?? null;
          detail.statusMsg = d.status_msg ?? null;
          const list = Array.isArray(d.comments) ? d.comments : [];
          detail.comments = list.length;
          detail.hasMore = d.has_more ?? null;
          detail.cursor = d.cursor != null ? String(d.cursor) : null;
          detail.total = d.total != null ? d.total : null;
          detail.sample = list.slice(0, 2).map((c) => ({
            id: c && c.cid != null ? String(c.cid) : null,
            text: String((c && c.text) || '').slice(0, 40),
            author: c && c.user && c.user.nickname ? String(c.user.nickname).slice(0, 24) : null,
            likes: c && c.digg_count != null ? c.digg_count : null,
            replies: c && c.reply_comment_total != null ? c.reply_comment_total : null
          }));
          // 选一条有回复的评论作为 commentReplies 的目标，没有就退而取第一条。
          const target =
            list.find((c) => c && c.cid != null && Number(c.reply_comment_total) > 0) ||
            list.find((c) => c && c.cid != null);
          if (target) {
            out.commentId = String(target.cid);
            out.commentRepliesTotal = target.reply_comment_total != null ? target.reply_comment_total : null;
          }
        }
        return detail;
      });

      await sleep(600);

      // 8b) 评论回复列表（commentReplies）：item_id=workId + comment_id。
      await run('commentReplies', async () => {
        if (!out.commentId) return { ok: false, note: 'no comment id from comments' };
        const p = baseParams();
        p.set('item_id', out.sampleWorkId || '');
        p.set('comment_id', out.commentId);
        p.set('cursor', '0');
        p.set('count', '20');
        p.set('item_type', '0');
        addFingerprint(p);
        addMsToken(p);
        const r = await request(
          'https://www.douyin.com/aweme/v1/web/comment/list/reply/?' + p,
          {
            referrer: 'https://www.douyin.com/video/' + (out.sampleWorkId || ''),
            headers: { accept: 'application/json, text/plain, */*' }
          },
          10000
        );
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          ms: r.ms,
          length: r.length ?? null,
          error: r.error ?? null,
          commentId: out.commentId,
          expectedReplies: out.commentRepliesTotal ?? null
        };
        const d = r.ok ? parseJson(r) : null;
        if (d) {
          detail.statusCode = d.status_code ?? null;
          detail.statusMsg = d.status_msg ?? null;
          const list = Array.isArray(d.comments) ? d.comments : [];
          detail.replies = list.length;
          detail.hasMore = d.has_more ?? null;
          detail.cursor = d.cursor != null ? String(d.cursor) : null;
          detail.total = d.total != null ? d.total : null;
          detail.sample = list.slice(0, 2).map((c) => ({
            id: c && c.cid != null ? String(c.cid) : null,
            text: String((c && c.text) || '').slice(0, 40),
            author: c && c.user && c.user.nickname ? String(c.user.nickname).slice(0, 24) : null
          }));
        }
        return detail;
      });

      await sleep(600);

      // 8c) 弹幕窗口（danmaku）：token/时长来自 detail，参数对齐 page-request.ts 的 danmaku 分支。
      await run('danmaku', async () => {
        if (!out.sampleWorkId) return { ok: false, note: 'no sample work id' };
        if (!out.danmakuToken) return { ok: false, note: 'no danmaku token in detail' };
        const duration = out.videoDurationMs || 32000;
        const start = 0;
        const end = Math.min(32000, duration);
        const p = baseParams();
        p.set('app_name', 'aweme');
        p.set('format', 'json');
        p.set('group_id', out.sampleWorkId);
        p.set('item_id', out.sampleWorkId);
        p.set('start_time', String(start));
        p.set('end_time', String(end));
        p.set('duration', String(duration));
        p.set('authentication_token', out.danmakuToken);
        addMsToken(p);
        const r = await request(
          'https://www.douyin.com/aweme/v1/web/danmaku/get_v2/?' + p,
          {
            referrer: 'https://www.douyin.com/video/' + out.sampleWorkId,
            headers: { accept: 'application/json, text/plain, */*' }
          },
          10000
        );
        const detail = {
          ok: r.ok && r.status === 200,
          status: r.status ?? null,
          ms: r.ms,
          length: r.length ?? null,
          error: r.error ?? null,
          windowMs: [start, end],
          durationMs: duration
        };
        const d = r.ok ? parseJson(r) : null;
        if (d) {
          detail.statusCode = d.status_code ?? null;
          detail.statusMsg = d.status_msg ?? null;
          const list = Array.isArray(d.danmaku_list) ? d.danmaku_list : [];
          detail.danmaku = list.length;
          detail.total = d.total != null ? d.total : null;
          detail.sample = list.slice(0, 3).map((x) => ({
            id: x && x.danmaku_id != null ? String(x.danmaku_id) : null,
            timeMs: x && x.offset_time != null ? Number(x.offset_time) : null,
            text: String((x && x.text) || '').slice(0, 30)
          }));
        }
        return detail;
      });

      out.riskAfter = riskSignals();
    } catch (error) {
      out.error = String(error);
    }
    out.running = false;
    out.finishedAt = Date.now();
  })();
  return 'started';
})()
