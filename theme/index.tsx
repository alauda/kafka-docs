import { Layout as DoomLayout } from '@alauda/doom/theme';

import { TrademarkFooter } from './TrademarkFooter';

// The storage calculator (docs/en/how_to/15-storage-sizing.mdx) is imported by one
// page only. Its styles are loaded here, with the theme, so that they are in the stylesheet every
// page links up front: imported from the component, `doom dev` (lazy compilation) rendered the
// calculator unstyled on the first visit to that page.
import './storage-calculator/storage-calculator.css';

export * from '@alauda/doom/theme';

// The local binding deliberately shadows the `Layout` re-exported above, so
// that every page carries the trademark notice in its footer. An explicit
// export wins over a star re-export of the same name; this is the pattern
// doom itself uses in lib/theme.js.
export const Layout = () => (
  <>
    <DoomLayout />
    <TrademarkFooter />
  </>
);
