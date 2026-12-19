import { useState } from "react";
import QuickSave, { SaveEntry } from "./QuickSave";
import { useMyList } from "../utils/myList";
import { FaTimes } from "react-icons/fa";
import { MediaCard } from "./MediaRow";

export type PosterGridItem = {
  key: string;
  title: string;
  entry?: SaveEntry;
  posterUrl: string;
  label?: string;
  year?: string;
  rating?: number;
};

type Props = {
  items: PosterGridItem[];
  showSort?: boolean;
  onSelect: (item: PosterGridItem) => void;
  onRemove?: (item: PosterGridItem) => void;
};

export default function PosterGrid({ items, onSelect, onRemove, showSort = true }: Props) {
  const list = useMyList();
  const [sort, setSort] = useState("");
  const ordered = [...items];
  if (sort === "rating") ordered.sort((a, b) => (b.rating || 0) - (a.rating || 0));
  if (sort === "year") ordered.sort((a, b) => Number(b.year || 0) - Number(a.year || 0));
  if (sort === "title") ordered.sort((a, b) => a.title.localeCompare(b.title));
  if (!items.length) return null;

  return (
    <>
      <div className="discover-filter-row grid-tools">
        <button className="discover-chip" onClick={() => onSelect(items[Math.floor(Math.random() * items.length)])}>
          Surprise me
        </button>
        {showSort && (
          <select className="discover-chip" aria-label="Sort loaded titles" value={sort} onChange={event => setSort(event.target.value)}>
            <option value="">Default order</option>
            <option value="rating">Highest rated</option>
            <option value="year">Newest first</option>
            <option value="title">A–Z</option>
          </select>
        )}
      </div>
      <div className="discover-grid">
        {ordered.map((item) => (
          <div key={item.key} className="grid-cell">
            <MediaCard
              shape="poster"
              item={{
                id: item.key,
                title: item.title,
                imageUrl: item.posterUrl,
                rating: item.rating,
                details: [item.year, item.label],
              }}
              onClick={() => onSelect(item)}
            />
            {item.entry && <QuickSave entry={item.entry} list={list} />}
            {onRemove ? (
              <button
                className="icon-button cw-remove-btn"
                onClick={() => onRemove(item)}
                aria-label={`Remove ${item.title}`}
                title="Remove"
              >
                <FaTimes />
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </>
  );
}
