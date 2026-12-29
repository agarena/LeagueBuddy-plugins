/* eslint-disable no-unused-vars */
/* global angular MediaService sourceList */

angular.module('listenone').controller('PlayListController', [
  '$scope',
  '$timeout',
  ($scope, $timeout) => {
    $scope.result = [];
    $scope.tab = sourceList[0].name;
    $scope.sourceList = sourceList;
    $scope.playlistFilters = {};
    $scope.allPlaylistFilters = {};
    $scope.currentFilterId = '';
    $scope.loading = true;
    $scope.showMore = false;
    $scope.noMore = false;
    let loadSeq = 0;

    $scope.$on('infinite_scroll:hit_bottom', (event, data) => {
      if ($scope.loading === true || $scope.noMore === true) {
        return;
      }
      $scope.loading = true;
      const seq = loadSeq;
      const offset = $scope.result.length;
      MediaService.showPlaylistArray(
        $scope.tab,
        offset,
        $scope.currentFilterId
      ).success((res) => {
        if (seq !== loadSeq) return;
        $scope.$evalAsync(() => {
          const more = res && Array.isArray(res.result) ? res.result : [];
          if (more.length === 0) $scope.noMore = true;
          $scope.result = $scope.result.concat(more);
          $scope.loading = false;
        });
      });
    });

    let initialLoadStarted = false;
    let initialLoadTimer = null;

    const runLoadPlaylist = () => {
      const offset = 0;
      const seq = ++loadSeq;
      $scope.showMore = false;
      $scope.noMore = false;
      $scope.loading = true;
      MediaService.showPlaylistArray(
        $scope.tab,
        offset,
        $scope.currentFilterId
      ).success((res) => {
        if (seq !== loadSeq) return;
        $scope.$evalAsync(() => {
          $scope.result = res && Array.isArray(res.result) ? res.result : [];
          $scope.loading = false;
        });
      });

      if (
        $scope.playlistFilters[$scope.tab] === undefined &&
        $scope.allPlaylistFilters[$scope.tab] === undefined
      ) {
        MediaService.getPlaylistFilters($scope.tab).success((res) => {
          $scope.$evalAsync(() => {
            $scope.playlistFilters[$scope.tab] =
              (res && res.recommend) || [];
            $scope.allPlaylistFilters[$scope.tab] = (res && res.all) || [];
          });
        });
      }
    };

    $scope.loadPlaylist = () => {
      if (initialLoadTimer) {
        $timeout.cancel(initialLoadTimer);
        initialLoadTimer = null;
      }
      if (!initialLoadStarted) {
        // 首帧后再拉取首页/榜单，避免和面板启动、恢复音频抢占主线程与网络
        initialLoadStarted = true;
        initialLoadTimer = $timeout(() => {
          initialLoadTimer = null;
          runLoadPlaylist();
        }, 350);
        return;
      }
      runLoadPlaylist();
    };

    $scope.changeTab = (newTab) => {
      $scope.tab = newTab;
      $scope.result = [];
      $scope.currentFilterId = '';
      $scope.loadPlaylist();
    };

    $scope.changeFilter = (filterId) => {
      $scope.result = [];
      $scope.currentFilterId = filterId;
      $scope.loadPlaylist();
    };

    $scope.toggleMorePlaylists = () => {
      $scope.showMore = !$scope.showMore;
    };
  },
]);
