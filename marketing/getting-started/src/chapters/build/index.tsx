import { ramp } from "../../lib/design";
import { useT } from "../../lib/clock";
import { ChapterTitle } from "../../ui/Chapter";
import { Explore } from "./Explore";
import { Reward } from "./Reward";
import { Talk } from "./Talk";
import { T } from "./plan";
import { Workspace } from "./Workspace";

/** Grant, request, four decisions, the tests, the working board, and where to go from here. The board covers the breadcrumb while it is as wide as the picture. */
export const Build = () => {
  const t = useT();
  return (
    <>
      <div style={{ opacity: Math.max(1 - ramp(t, T.mine, T.mine + 10), ramp(t, T.result + 26, T.result + 40)) }}><ChapterTitle id="build" /></div>
      <Workspace />
      <Talk />
      <Reward />
      <Explore />
    </>
  );
};
