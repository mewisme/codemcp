import { ChapterTitle } from "../../ui/Chapter";
import { Beside, Reply } from "./Beside";
import { Gates } from "./Gates";
import { Modes } from "./Modes";
import { Once } from "./Once";
import { Practice, PracticeTag } from "./Practice";
import { PracticeWindow } from "./PracticeWindow";

export const Decide = () => (
  <>
    <ChapterTitle id="decide" />
    <Gates />
    <Modes />
    <Practice />
    <PracticeWindow />
    <Beside />
    <Reply />
    <Once />
    <PracticeTag />
  </>
);
