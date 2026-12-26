import Activity from "@loadsheet/ui/views/Activity.vue";
import Fixes from "@loadsheet/ui/views/Fixes.vue";
import MySkills from "@loadsheet/ui/views/MySkills.vue";
import NotFound from "@loadsheet/ui/views/NotFound.vue";
import Pack from "@loadsheet/ui/views/Pack.vue";
import Report from "@loadsheet/ui/views/Report.vue";
import ReportShell from "@loadsheet/ui/views/ReportShell.vue";
import Usage from "@loadsheet/ui/views/Usage.vue";
import Wrapped from "@loadsheet/ui/views/Wrapped.vue";
import type { RouteLocationRaw, RouteRecordRaw } from "vue-router";

/**
  The page's hash routes, under the names `@loadsheet/ui` links by. `home` is where `/` goes when the CLI inlined a
  report: the user's own report, or the pack it read.
*/
export function routes(home?: RouteLocationRaw): RouteRecordRaw[] {
  return [
    { path: "/", name: "home", redirect: home ?? { name: "report" } },
    {
      path: "/report",
      component: ReportShell,
      children: [
        { path: "", name: "report", component: Report },
        { path: "fixes", name: "fixes", component: Fixes },
        { path: "usage", name: "usage", component: Usage },
        { path: "activity", name: "activity", component: Activity },
        { path: "skills", name: "my-skills", component: MySkills },
      ],
    },
    { path: "/wrapped", name: "wrapped", component: Wrapped },
    // owner/repo, or owner/repo/dir for a pack that lives in a folder of a bigger repository.
    { path: "/pack/:slug+", name: "pack", component: Pack },
    { path: "/:rest(.*)*", component: NotFound },
  ];
}
