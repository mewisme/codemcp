// Which buttons of a row are drawn joined. Only the parts of one split button are: they name the same `group`. Everything
// else stands alone, and a destructive, link or disabled part always does, so its cue or reason stays readable.
import type { Button } from "../ui/presentation/actions.js";

export function actionClusters(items: readonly Button[]): Button[][] {
  const clusters: Button[][] = [];
  let joined: Button[] | undefined;
  for (const b of items) {
    const apart = b.group === undefined || b.danger === true || b.link === true || b.disabledReason !== undefined;
    if (!apart && joined?.[0]!.group === b.group) joined!.push(b);
    else {
      clusters.push([b]);
      joined = apart ? undefined : clusters[clusters.length - 1];
    }
  }
  return clusters;
}
