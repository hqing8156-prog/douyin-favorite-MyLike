(() => {
  // 共享对象：各步骤完成时立即写回，Rust 轮询即可看到中间结果（即使 likes 请求一直挂起）。
  const out = (window.__mylikeProbe = { running: true, startedAt: Date.now() });
  const fetchT = async (url, opts, ms) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const t0 = Date.now();
    try {
      const res = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        ...opts,
        signal: controller.signal
      });
      const text = await res.text();
      return { ok: true, status: res.status, ms: Date.now() - t0, length: text.length, text };
    } catch (e) {
      return {
        ok: false,
        ms: Date.now() - t0,
        error: String(e),
        errorName: e && e.name ? String(e.name) : null
      };
    } finally {
      clearTimeout(timer);
    }
  };
  (async () => {
    try {
      out.visibility = document.visibilityState;
      out.readyState = document.readyState;
      out.href = location.href;
      out.fetchWrapped = String(fetch).startsWith('function(e,r)');
      out.xhrWrapped = !/^function\s+XMLHttpRequest\(\)/.test(String(XMLHttpRequest.prototype.open));

      // 1) 登录身份接口：未登录时平台很快返回 status_code=8（"用户未登录"）
      const self = await fetchT(
        'https://www.douyin.com/aweme/v1/web/user/profile/self/?device_platform=webapp&aid=6383&channel=channel_pc_web&version_code=290100&version_name=29.1.0&update_version_code=170400&cookie_enabled=true&platform=PC',
        {},
        6000
      );
      out.self = {
        ok: self.ok,
        status: self.status ?? null,
        ms: self.ms,
        length: self.length ?? null,
        error: self.error ?? null,
        errorName: self.errorName ?? null
      };
      if (self.ok) {
        try {
          const j = JSON.parse(self.text);
          out.self.statusCode = j.status_code ?? null;
          out.self.statusMsg = j.status_msg ?? null;
          out.self.nickname = j.user && j.user.nickname ? String(j.user.nickname) : null;
          out.self.hasUser = !!(j.user && typeof j.user === 'object');
          out.self.hasSecUid = !!(j.user && j.user.sec_uid);
        } catch (e) {
          out.self.preview = self.text.slice(0, 120);
        }
      }

      // 2) 喜欢列表：照搬 apps/desktop/src/main/douyin/page-request.ts 的 likes 参数
      const params = new URLSearchParams({
        device_platform: 'webapp',
        aid: '6383',
        channel: 'channel_pc_web',
        version_code: '290100',
        version_name: '29.1.0',
        update_version_code: '170400',
        cookie_enabled: 'true',
        platform: 'PC',
        count: '20',
        max_cursor: '0'
      });
      params.set('pc_client_type', '1');
      params.set('browser_language', navigator.language);
      params.set('browser_platform', navigator.platform);
      params.set('browser_online', String(navigator.onLine));
      if (navigator.hardwareConcurrency) {
        params.set('cpu_core_num', String(navigator.hardwareConcurrency));
      }
      const chrome = navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1];
      if (chrome) {
        params.set('browser_name', 'Chrome');
        params.set('browser_version', chrome);
        params.set('engine_name', 'Blink');
        params.set('engine_version', chrome);
      }
      const os = /Windows/.test(navigator.userAgent)
        ? 'Windows'
        : /Macintosh/.test(navigator.userAgent)
          ? 'Mac OS'
          : /Linux/.test(navigator.userAgent)
            ? 'Linux'
            : '';
      if (os) params.set('os_name', os);
      if (typeof screen !== 'undefined') {
        params.set('screen_width', String(screen.width));
        params.set('screen_height', String(screen.height));
      }
      try {
        const token = document.cookie.match(/(?:^|;\s*)msToken=([^;]+)/)?.[1];
        if (token) {
          try {
            params.set('msToken', decodeURIComponent(token));
          } catch (_) {
            params.set('msToken', token);
          }
        }
      } catch (_) {}

      const likes = await fetchT(
        'https://www.douyin.com/aweme/v1/web/aweme/favorite/?' + params,
        {
          referrer: 'https://www.douyin.com/user/self?showTab=like',
          headers: { accept: 'application/json, text/plain, */*' }
        },
        8000
      );
      out.likes = {
        ok: likes.ok,
        status: likes.status ?? null,
        ms: likes.ms,
        length: likes.length ?? null,
        error: likes.error ?? null,
        errorName: likes.errorName ?? null
      };
      if (likes.ok) {
        try {
          const data = JSON.parse(likes.text);
          out.likes.statusCode = data.status_code ?? null;
          out.likes.statusMsg = data.status_msg ?? null;
          out.likes.hasMore = data.has_more ?? null;
          out.likes.maxCursor =
            data.max_cursor !== undefined && data.max_cursor !== null ? String(data.max_cursor) : null;
          out.likes.itemCount = Array.isArray(data.aweme_list) ? data.aweme_list.length : null;
          out.likes.sample = (Array.isArray(data.aweme_list) ? data.aweme_list.slice(0, 3) : []).map(
            (a) => ({
              id: a.aweme_id ? String(a.aweme_id) : null,
              desc: String(a.desc || '').slice(0, 60),
              awemeType: a.aweme_type ?? null,
              images: Array.isArray(a.images) ? a.images.length : 0,
              author: a.author && a.author.nickname ? String(a.author.nickname).slice(0, 30) : null
            })
          );
        } catch (e) {
          out.likes.parseError = String(e);
          out.likes.preview = likes.text.slice(0, 200);
        }
      }
    } catch (error) {
      out.error = String(error);
    }
    out.running = false;
    out.finishedAt = Date.now();
  })();
  return 'started';
})()
