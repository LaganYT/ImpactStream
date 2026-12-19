import { FaCheck, FaPlus } from "react-icons/fa";
import type { MyListItem, useMyList } from "../utils/myList";

export type SaveEntry = Omit<MyListItem, "addedAt">;

export default function QuickSave({ entry, list }: {
  entry: SaveEntry;
  list: ReturnType<typeof useMyList>;
}) {
  const saved = list.isInList(entry);
  const label = saved ? "Remove from My List" : "Add to My List";
  return (
    <button
      className="icon-button quick-save"
      aria-label={label + " • " + entry.title}
      title={label}
      aria-pressed={saved}
      onClick={() => list.toggle(entry)}
    >
      {saved ? <FaCheck /> : <FaPlus />}
    </button>
  );
}
