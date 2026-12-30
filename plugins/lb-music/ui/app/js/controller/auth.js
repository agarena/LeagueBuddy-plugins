/* eslint-disable import/no-unresolved */
/* eslint-disable global-require */
/* global angular MediaService LB */
angular.module('listenone').controller('AuthController', [
  '$scope',
  ($scope) => {
    $scope.loginProgress = false;
    $scope.loginType = 'email';
    $scope.loginSourceList = MediaService.getLoginProviders().map(
      (i) => i.name
    );
    $scope.musicAuth = {};
    $scope.loginState = {
      provider: '',
      status: 'idle',
      message: '',
      qrcode: '',
      busy: false,
    };

    let loginGeneration = 0;
    let loginPollTimer = 0;
    let loginStartedAt = 0;
    let loginQishuiToken = '';
    let loginProvider = '';

    const hasLB = () =>
      typeof LB !== 'undefined' && LB && typeof LB.api === 'function';

    function isCurrentLogin(generation) {
      return generation === loginGeneration;
    }

    function stopLoginFlow() {
      loginGeneration += 1;
      if (loginPollTimer) {
        clearTimeout(loginPollTimer);
        loginPollTimer = 0;
      }
      loginQishuiToken = '';
    }

    function updateLoginState(patch) {
      $scope.$evalAsync(() => {
        Object.assign($scope.loginState, patch || {});
      });
    }

    function applyAuthResult(source, data) {
      $scope.$evalAsync(() => {
        if (data && data.status === 'success') {
          $scope.setMusicAuth(source, data.data || {});
        } else {
          $scope.setMusicAuth(source, {});
        }
      });
    }

    function refreshProvider(source) {
      if (!source) return;
      try {
        MediaService.getUser(source).success((data) =>
          applyAuthResult(source, data)
        );
      } catch (_) {
        applyAuthResult(source, null);
      }
    }

    $scope.refreshAuthStatus = () => {
      $scope.loginSourceList.forEach((source) => refreshProvider(source));
    };

    $scope.logout = (source) => {
      $scope.$evalAsync(() => $scope.setMusicAuth(source, {}));
      try {
        Promise.resolve(MediaService.logout(source))
          .catch(() => {})
          .then(() => {
            setTimeout(() => $scope.refreshAuthStatus(), 300);
          });
      } catch (_) {
        setTimeout(() => $scope.refreshAuthStatus(), 300);
      }
    };

    $scope.is_login = (source) =>
      !!($scope.musicAuth[source] && $scope.musicAuth[source].is_login);

    $scope.setMusicAuth = (source, data) => {
      $scope.musicAuth[source] = data || {};
    };

    $scope.getLoginUrl = (source) => MediaService.getLoginUrl(source);

    function finishLoginSuccess(source, generation) {
      if (generation !== undefined && !isCurrentLogin(generation)) return;
      stopLoginFlow();
      updateLoginState({
        provider: source,
        status: 'success',
        message: '登录成功',
        qrcode: '',
        busy: false,
      });
      refreshProvider(source);
    }

    function failLogin(message) {
      stopLoginFlow();
      updateLoginState({
        status: 'error',
        message: message || '登录失败，请重试',
        qrcode: '',
        busy: false,
      });
    }

    function startHostWindowLogin(source, generation) {
      const statusRoute =
        source === 'qq' ? '/api/qq/login/status' : '/api/login/status';
      const waitingText =
        source === 'qq'
          ? '已打开 QQ 音乐登录窗口，请在窗口中完成登录…'
          : '已打开网易云音乐登录窗口，请在窗口中完成登录…';
      updateLoginState({
        provider: source,
        status: 'pending',
        message: waitingText,
        qrcode: '',
        busy: true,
      });

      function pollStatus() {
        if (!isCurrentLogin(generation)) return;
        if (Date.now() - loginStartedAt > 240000) {
          failLogin('登录超时，请重新尝试');
          return;
        }
        LB.api(statusRoute)
          .then((data) => {
            if (!isCurrentLogin(generation)) return;
            if (data && data.loggedIn) {
              finishLoginSuccess(source, generation);
              return;
            }
            loginPollTimer = setTimeout(pollStatus, 1500);
          })
          .catch(() => {
            if (!isCurrentLogin(generation)) return;
            loginPollTimer = setTimeout(pollStatus, 2500);
          });
      }
      loginPollTimer = setTimeout(pollStatus, 1200);

      LB.api('/api/lb/auth/open', {
        method: 'POST',
        body: { provider: source, async: true },
      })
        .then((res) => {
          if (!isCurrentLogin(generation)) return;
          if (res && res.ok === false) {
            failLogin(res.message || res.error || '打开登录窗口失败');
            return;
          }
          if (res && res.ok && !res.pending) {
            finishLoginSuccess(source, generation);
          }
        })
        .catch((err) => {
          if (!isCurrentLogin(generation)) return;
          failLogin((err && (err.message || err.code)) || '打开登录窗口失败');
        });
    }

    function scheduleQishuiCheck(generation, delay) {
      if (!isCurrentLogin(generation)) return;
      loginPollTimer = setTimeout(
        () => checkQishuiQr(generation),
        Math.max(1000, Number(delay) || 3000)
      );
    }

    function handleQishuiStatus(generation, result) {
      if (!isCurrentLogin(generation)) return;
      if (result && result.loggedIn) {
        finishLoginSuccess('qishui', generation);
        return;
      }
      const code = Number(
        (result && (result.errorCode || result.error_code)) || 0
      );
      const status = String((result && result.status) || 'waiting');
      if (
        code === 2 ||
        status === 'expired' ||
        status === 'reauth_required' ||
        (result && result.reauthRequired)
      ) {
        stopLoginFlow();
        updateLoginState({
          status: 'expired',
          message:
            result && result.reauthRequired
              ? '登录状态已失效，请重新获取二维码'
              : '二维码已过期，请重新获取',
          qrcode: '',
          busy: false,
        });
        return;
      }
      if (status === 'mfa_cancelled') {
        failLogin('二次验证已取消，请重新获取二维码');
        return;
      }
      if (status === 'missing_token') {
        failLogin('登录 token 缺失，请重新获取二维码');
        return;
      }
      if (status === 'error') {
        updateLoginState({
          status: 'waiting',
          message: '登录状态检查失败，正在重试…',
          busy: true,
        });
        scheduleQishuiCheck(generation, 6000);
        return;
      }
      if (status === 'verifying') {
        updateLoginState({
          status,
          message: '扫码已确认，正在验证账号…',
          busy: true,
        });
        scheduleQishuiCheck(generation, 6000);
        return;
      }
      if (code === 7 || status === 'rate_limited') {
        updateLoginState({
          status,
          message: '请求较频繁，稍后自动继续检查…',
          busy: true,
        });
        scheduleQishuiCheck(
          generation,
          Number(result && result.retryAfterMs) || 60000
        );
        return;
      }
      if (status === 'scanned' || status === '2') {
        updateLoginState({
          status: 'scanned',
          message: '已扫码，请在手机确认…',
          busy: true,
        });
      } else {
        updateLoginState({
          status: 'waiting',
          message: '请使用抖音 App 扫码并确认登录',
          busy: true,
        });
      }
      scheduleQishuiCheck(generation, 3000);
    }

    function checkQishuiQr(generation) {
      if (!isCurrentLogin(generation) || !loginQishuiToken) return;
      if (Date.now() - loginStartedAt > 300000) {
        stopLoginFlow();
        updateLoginState({
          status: 'expired',
          message: '二维码已过期，请重新获取',
          qrcode: '',
          busy: false,
        });
        return;
      }
      LB.api(
        `/api/qishui/login/check?token=${encodeURIComponent(
          loginQishuiToken
        )}`
      )
        .then((result) => handleQishuiStatus(generation, result))
        .catch((err) => {
          if (!isCurrentLogin(generation)) return;
          const data = err && err.data;
          if (data && (data.loggedIn || data.status)) {
            handleQishuiStatus(generation, data);
            return;
          }
          updateLoginState({
            status: 'waiting',
            message: '登录状态检查失败，正在重试…',
            busy: true,
          });
          scheduleQishuiCheck(generation, 6000);
        });
    }

    function startQishuiQrLogin(generation) {
      updateLoginState({
        provider: 'qishui',
        status: 'loading',
        message: '正在生成登录二维码…',
        qrcode: '',
        busy: true,
      });
      LB.api('/api/qishui/login/qrcode')
        .then((data) => {
          if (!isCurrentLogin(generation)) return;
          if (!data || !data.token || !data.qrcode) {
            failLogin(
              (data && (data.message || data.error)) || '生成登录二维码失败'
            );
            return;
          }
          loginQishuiToken = data.token;
          updateLoginState({
            status: 'waiting',
            message: '请使用抖音 App 扫码并确认登录',
            qrcode: data.qrcode,
            busy: true,
          });
          scheduleQishuiCheck(generation, 1500);
        })
        .catch((err) => {
          if (!isCurrentLogin(generation)) return;
          failLogin(
            (err && err.data && (err.data.message || err.data.error)) ||
              (err && err.message) ||
              '生成登录二维码失败'
          );
        });
    }

    $scope.openLogin = (source) => {
      const provider = String(source || '').trim();
      if (!provider || $scope.loginSourceList.indexOf(provider) === -1) {
        return null;
      }
      stopLoginFlow();
      const generation = loginGeneration;
      loginProvider = provider;
      loginStartedAt = Date.now();
      loginQishuiToken = '';
      if (!hasLB()) {
        failLogin('插件后端未就绪，请稍后重试');
        return null;
      }
      if (provider === 'qishui') {
        startQishuiQrLogin(generation);
      } else {
        startHostWindowLogin(provider, generation);
      }
      return null;
    };

    if (
      typeof LB !== 'undefined' &&
      LB &&
      typeof LB.onBackendEvent === 'function'
    ) {
      const offAuthEvent = LB.onBackendEvent((evt) => {
        if (!evt || typeof evt !== 'object') return;
        if (evt.channel !== 'auth.login' && evt.channel !== 'auth.changed') {
          return;
        }
        const payload = evt.payload || {};
        const provider = payload.provider;
        if (
          provider === 'netease' ||
          provider === 'qq' ||
          provider === 'qishui'
        ) {
          refreshProvider(provider);
        } else {
          $scope.refreshAuthStatus();
        }
        if (provider && provider === loginProvider) {
          if (evt.channel === 'auth.login') {
            if (payload.ok && isCurrentLogin(loginGeneration)) {
              finishLoginSuccess(provider, loginGeneration);
            } else if (payload.ok === false && isCurrentLogin(loginGeneration)) {
              failLogin(
                (payload.error && payload.error.message) || '登录失败'
              );
            }
          }
        }
      });
      $scope.$on('$destroy', () => {
        if (typeof offAuthEvent === 'function') offAuthEvent();
      });
    }

    $scope.$on('dialog:closed', (event, dialogType) => {
      if (dialogType === 11) {
        stopLoginFlow();
        updateLoginState({ busy: false });
      }
    });

    $scope.$on('$destroy', () => {
      stopLoginFlow();
    });
  },
]);
