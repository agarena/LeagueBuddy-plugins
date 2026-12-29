/* eslint-disable import/no-unresolved */
/* eslint-disable global-require */
/* eslint-disable no-undef */
/* eslint-disable no-param-reassign */
/* global angular i18next sourceList platformSourceList */
angular.module('listenone').controller('ProfileController', [
  '$scope',
  ($scope) => {
    let defaultLang = 'zh-CN';
    const supportLangs = ['zh-CN', 'en-US'];
    if (supportLangs.indexOf(navigator.language) !== -1) {
      defaultLang = navigator.language;
    }
    if (supportLangs.indexOf(localStorage.getObject('language')) !== -1) {
      defaultLang = localStorage.getObject('language');
    }
    $scope.lastestVersion = '';
    $scope.theme = '';
    $scope.proxyModes = [
      { name: 'system', displayId: '_PROXY_SYSTEM' },
      { name: 'direct', displayId: '_PROXY_DIRECT' },
      { name: 'custom', displayId: '_PROXY_CUSTOM' },
    ];

    [$scope.proxyModeInput] = $scope.proxyModes;
    [$scope.proxyMode] = $scope.proxyModes;
    $scope.proxyProtocols = ['http', 'https', 'quic', 'socks4', 'socks5'];

    $scope.proxyProtocol = 'http';
    $scope.proxyRules = '';

    $scope.changeProxyProtocol = (newProtocol) => {
      $scope.proxyProtocol = newProtocol;
    };

    $scope.changeProxyMode = (newMode) => {
      $scope.proxyModeInput = newMode;
    };

    $scope.setProxyConfig = () => {
      $scope.proxyMode = $scope.proxyModeInput;
    };

    $scope.getProxyConfig = () => {};

    $scope.initProfile = () => {};

    // 沙箱 iframe（无 allow-same-origin）里 axios 读取 document.cookie 会抛 SecurityError，
    // 这里改用不触碰 cookie 的 fetch / XHR 相对路径加载插件内静态资源。
    const loadText = (url) => {
      const tryXhr = () => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.responseText);
          else reject(new Error('HTTP ' + xhr.status));
        };
        xhr.onerror = () => reject(new Error('XHR 加载失败'));
        xhr.send();
      });
      if (typeof fetch === 'function') {
        return fetch(url).then((res) => {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.text();
        }).catch(() => tryXhr());
      }
      return tryXhr();
    };

    $scope.setLang = (langKey) => {
      // You can change the language during runtime
      i18next.changeLanguage(langKey).then((t) => {
        loadText('i18n/zh-CN.json').then((text) => {
          const data = JSON.parse(text);
          $scope.$evalAsync(() => {
            Object.keys(data).forEach((key) => {
              $scope[key] = t(key);
            });
            sourceList.forEach((item) => {
              item.displayText = t(item.displayId);
            });
            platformSourceList.forEach((item) => {
              item.displayText = t(item.displayId);
            });
            $scope.proxyModes.forEach((item) => {
              item.displayText = t(item.displayId);
            });
          });
        }).catch(() => {});
        localStorage.setObject('language', langKey);
      });
    };
    $scope.setLang(defaultLang);

    const themeFiles = {
      white: ['css/iparanoid.css', 'css/common.css'],
      black: ['css/origin.css', 'css/common.css'],
      white2: ['css/iparanoid2.css', 'css/common2.css'],
      black2: ['css/origin2.css', 'css/common2.css'],
    };
    let defaultTheme = 'black';
    $scope.setTheme = (theme) => {
      // 插件 iframe 内固定使用 Listen1 深色主题（避免自带主题切换破坏宿主统一深色风格）
      theme = 'black'; // eslint-disable-line no-param-reassign
      $scope.theme = theme;

      const keys = ['theme-css', 'common-css'];
      for (let i = 0; i < themeFiles[theme].length; i += 1) {
        document.getElementById(keys[i]).href = themeFiles[theme][i];
      }
      localStorage.setObject('theme', theme);
      loadText('images/feather-sprite.svg').then((svg) => {
        const container = document.getElementById('feather-container');
        if (container) container.innerHTML = svg;
      }).catch(() => {});
    };
    $scope.setTheme(defaultTheme);
  },
]);
