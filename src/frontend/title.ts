// The browser tab title: what is open, most specific first, then the app
// name, so tabs stay apart when several are open ("Repositories / DiffBadger").
import { createContext, useContext, useEffect } from "react";

const titleOf = (text: string) => `${text} / DiffBadger`;

export function useDocumentTitle(text: string) {
  useEffect(() => {
    document.title = titleOf(text);
  }, [text]);
}

// A page can name what is open inside it, such as a repository and its tab.
// The shell shows that in place of the page name while it stays mounted.
// The shell owns document.title so a child's effect, which React runs before
// its parent's, is never overwritten by the page name.
export const TitleDetail = createContext<(text: string | null) => void>(
  () => {},
);

export function useTitleDetail(text: string) {
  const set = useContext(TitleDetail);
  useEffect(() => {
    set(text);
    return () => set(null);
  }, [set, text]);
}
