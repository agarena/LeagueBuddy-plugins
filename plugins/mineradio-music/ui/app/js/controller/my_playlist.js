/* eslint-disable no-unused-vars */
/* global angular MediaService */

angular.module('listenone').controller('MyPlayListController', [
  '$scope',
  '$timeout',
  ($scope, $timeout) => {
    $scope.myplaylists = [];
    $scope.favoriteplaylists = [];

    $scope.loadMyPlaylist = () => {
      try {
        MediaService.showMyPlaylist().success((data) => {
          $scope.$evalAsync(() => {
            $scope.myplaylists =
              data && Array.isArray(data.result)
                ? data.result.filter(Boolean)
                : [];
          });
        });
      } catch (_) {
        $scope.$evalAsync(() => {
          $scope.myplaylists = [];
        });
      }
    };

    $scope.loadFavoritePlaylist = () => {
      try {
        MediaService.showFavPlaylist().success((data) => {
          $scope.$evalAsync(() => {
            $scope.favoriteplaylists =
              data && Array.isArray(data.result)
                ? data.result.filter(Boolean)
                : [];
          });
        });
      } catch (_) {
        $scope.$evalAsync(() => {
          $scope.favoriteplaylists = [];
        });
      }
    };

    $scope.$watch('current_tag', (newValue, oldValue) => {
      if (newValue !== oldValue) {
        if (newValue === '1') {
          $scope.myplaylists = [];
          $scope.loadMyPlaylist();
        }
      }
    });
    $scope.$on('myplaylist:update', (event, data) => {
      $scope.loadMyPlaylist();
    });

    $scope.$on('favoriteplaylist:update', (event, data) => {
      $scope.loadFavoritePlaylist();
    });
  },
]);
