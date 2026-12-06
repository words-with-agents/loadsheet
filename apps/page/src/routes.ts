import {
  Activity,
  Fixes,
  Landing,
  MySkills,
  NotFound,
  Pack,
  Report,
  ReportShell,
  Usage,
  Wrapped,
} from "@loadsheet/ui";
import type { RouteLocationRaw, RouteRecordRaw } from "vue-router";

/**
  The page's hash routes, under the names `@loadsheet/ui` links by. `home` is where `/` goes when the CLI inlined a
  report: the user's own report, or the pack it read.
*/
export function routes(home?: RouteLocationRaw): RouteRecordRaw[] {
  return [
    home
      ? { path: "/", name: "home", redirect: home }
      : { path: "/", name: "home", component: Landing },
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
