/* global angular MediaService */
const platformSourceList = [
  {
    name: 'my_created_playlist',
    displayId: '_MY_CREATED_PLAYLIST',
  },
  {
    name: 'my_favorite_playlist',
    displayId: '_MY_FAVORITE_PLAYLIST',
  },
  {
    name: 'recommend_playlist',
    displayId: '_RECOMMEND_PLAYLIST',
  },
];
angular.module('listenone').controller('PlatformController', [
  '$scope',
  ($scope) => {
    $scope.myPlatformPlaylists = [];
    $scope.myPlatformUser = {};
    $scope.platformSourceList = platformSourceList;
    $scope.tab = platformSourceList[0].name;
    let loadSeq = 0;

    $scope.loadPlatformPlaylists = () => {
      if (!($scope.myPlatformUser && $scope.myPlatformUser.platform)) {
        $scope.myPlatformPlaylists = [];
        return;
      }
      const seq = ++loadSeq;
      let getPlaylistFn = MediaService.getUserCreatedPlaylist;
      if ($scope.tab === 'recommend_playlist') {
        getPlaylistFn = MediaService.getRecommendPlaylist;
      } else if ($scope.tab === 'my_favorite_playlist') {
        getPlaylistFn = MediaService.getUserFavoritePlaylist;
      }
      const user = $scope.myPlatformUser;
      let request = null;
      try {
        request = getPlaylistFn(user.platform, {
          user_id: user.user_id,
        });
      } catch (_) {
        request = null;
      }
      if (!request || typeof request.success !== 'function') {
        $scope.$evalAsync(() => {
          if (seq === loadSeq) $scope.myPlatformPlaylists = [];
        });
        return;
      }
      request.success((response) => {
        if (seq !== loadSeq) return;
        $scope.$evalAsync(() => {
          const data = (response && response.data) || {};
          $scope.myPlatformPlaylists = Array.isArray(data.playlists)
            ? data.playlists
            : [];
        });
      });
    };

    $scope.initPlatformController = (user) => {
      $scope.tab = platformSourceList[0].name;
      $scope.myPlatformUser = user;
      $scope.myPlatformPlaylists = [];
      $scope.loadPlatformPlaylists();
    };

    $scope.$on('myplatform:update', (event, user) => {
      $scope.initPlatformController(user);
    });

    $scope.changeTab = (name) => {
      $scope.tab = name;
      $scope.myPlatformPlaylists = [];
      $scope.loadPlatformPlaylists();
    };
  },
]);
