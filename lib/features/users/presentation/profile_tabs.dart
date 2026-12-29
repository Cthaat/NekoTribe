part of 'profile_screen.dart';

class _ProfilePages extends StatelessWidget {
  const _ProfilePages({
    required this.controller,
    required this.headerScroll,
    required this.onLoadMore,
    required this.toolbar,
    required this.summary,
    required this.tabHeader,
    required this.pageSlivers,
  });

  final TabController controller;
  final ScrollController headerScroll;
  final VoidCallback onLoadMore;
  final PreferredSizeWidget toolbar;
  final Widget summary, tabHeader;
  final List<Widget> Function(int) pageSlivers;

  @override
  Widget build(BuildContext context) => Column(
    children: [
      SizedBox(
        height:
            toolbar.preferredSize.height + MediaQuery.paddingOf(context).top,
        child: toolbar,
      ),
      Expanded(
        child: NestedScrollView(
          controller: headerScroll,
          headerSliverBuilder: (context, _) => [
            summary,
            SliverOverlapAbsorber(
              handle: NestedScrollView.sliverOverlapAbsorberHandleFor(context),
              sliver: tabHeader,
            ),
          ],
          body: TabBarView(
            controller: controller,
            children: [
              for (var i = 0; i < controller.length; i++)
                Builder(
                  builder: (context) =>
                      NotificationListener<ScrollUpdateNotification>(
                        onNotification: (event) {
                          if (i == 0 &&
                              controller.index == i &&
                              event.depth == 0 &&
                              event.metrics.axis == Axis.vertical &&
                              event.metrics.extentAfter < 200) {
                            onLoadMore();
                          }
                          return false;
                        },
                        child: CustomScrollView(
                          key: PageStorageKey(i),
                          slivers: [
                            SliverOverlapInjector(
                              handle:
                                  NestedScrollView.sliverOverlapAbsorberHandleFor(
                                    context,
                                  ),
                            ),
                            ...pageSlivers(i),
                          ],
                        ),
                      ),
                ),
            ],
          ),
        ),
      ),
    ],
  );
}

class _ProfileTabsDelegate extends SliverPersistentHeaderDelegate {
  const _ProfileTabsDelegate({required this.controller, required this.labels});

  final TabController controller;
  final List<String> labels;

  @override
  double get minExtent => 54;

  @override
  double get maxExtent => 54;

  @override
  Widget build(
    BuildContext context,
    double shrinkOffset,
    bool overlapsContent,
  ) {
    return LiquidGlassSurface(
      preset: LiquidGlassPreset.stickyHeader,
      borderRadius: BorderRadius.zero,
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
      child: AnimatedBuilder(
        animation: controller,
        builder: (context, _) => LiquidGlassSegmentedControl<int>(
          tabController: controller,
          options: labels.indexed.toList(),
          selected: controller.index,
          onSelect: controller.animateTo,
        ),
      ),
    );
  }

  @override
  bool shouldRebuild(covariant _ProfileTabsDelegate oldDelegate) =>
      oldDelegate.controller != controller || oldDelegate.labels != labels;
}
