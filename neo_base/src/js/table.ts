'use strict';

(function (Drupal, once) {

  /**
   * The row whose cells define the column widths.
   *
   * Prefers the real <thead>, which stays measurable even under .table--sticky:
   * the row is painted out with visibility: hidden, which leaves it laid out and
   * still defining the columns.
   */
  function getMeasureCells(table: HTMLElement): HTMLTableCellElement[] {
    const row = table.querySelector<HTMLTableRowElement>(':scope > thead > tr')
      || table.querySelector<HTMLTableRowElement>(':scope > tbody > tr');
    return row ? Array.from(row.children) as HTMLTableCellElement[] : [];
  }

  function setVar(wrapper: HTMLElement, name: string, value: number): void {
    const next = `${Math.round(value * 100) / 100}px`;
    if (wrapper.style.getPropertyValue(name) !== next) {
      wrapper.style.setProperty(name, next);
    }
  }

  /** Never let the grip shrink past something you can still grab. */
  const MIN_THUMB = 28;

  /**
   * What pinning has to leave behind to be worth doing.
   *
   * Pinning is a trade: every pixel a pinned column holds is a pixel the
   * scrollport loses, and every column between the two groups has to pass
   * through what is left. The rule this replaced weighed the left group against
   * 60% of the wrapper and never counted the right group at all, so the two
   * could blow the budget together while each looked modest on its own. On
   * /admin/content at a 500px viewport they pinned 92% of a 376px scrollport --
   * 32px through which to read 402px of columns -- and the guard missed firing
   * by 0.6px.
   *
   * So the budget is measured against what remains, never against one group.
   * The share alone cannot carry it, because 40% of a phone-width scrollport is
   * still too narrow to read a column through; the floor takes over below about
   * 400px, where the share stops meaning anything.
   */
  const MIN_SCROLLPORT = 160;
  const SCROLLPORT_SHARE = 0.4;

  /**
   * The scrollbar that stands in for the one on .table--inner.
   *
   * The real one is unreachable: it sits at the foot of a table that can run
   * thousands of pixels past the bottom of the screen, and .table--inner hides
   * it besides. This is a rail held against the bottom of the viewport, clear
   * of anything displacing that edge (a sticky form-actions bar, say) by way of
   * --spacing-neo-b, so the table can be scrolled from wherever the page is.
   *
   * The grip is drawn rather than being a real scrollbar on a real overflowing
   * element. A native one cannot be relied on to be visible: Firefox on macOS
   * gives it the platform's overlay scrollbar, which takes no layout space and
   * fades out a moment after scrolling, so the control was invisible at rest in
   * the one browser and a permanent styled bar in the other. A control whose
   * whole purpose is to advertise that the table scrolls has to be there before
   * you touch it.
   *
   * Built on the first tick that finds an overflow rather than up front, so the
   * many tables in a form that fit their wrapper never gain the node.
   */
  function ensureScrollbar(wrapper: HTMLElement, inner: HTMLElement): HTMLElement {
    const existing = wrapper.querySelector<HTMLElement>(':scope > .table--scroll');
    if (existing) {
      return existing;
    }

    const bar = document.createElement('div');
    bar.className = 'table--scroll';
    // It carries no content of its own, and the table it scrolls is already in
    // the accessibility tree.
    bar.setAttribute('aria-hidden', 'true');
    const thumb = document.createElement('div');
    thumb.className = 'table--scroll-thumb';
    bar.appendChild(thumb);
    wrapper.appendChild(bar);

    inner.addEventListener('scroll', () => layoutScrollbar(bar, inner));

    // Dragging the grip. The listeners go on the window rather than the grip,
    // because the pointer leaves a 10px-tall strip almost at once and the drag
    // has to keep following it.
    let originX = 0;
    let originScroll = 0;
    const onMove = (event: PointerEvent) => {
      const travel = bar.clientWidth - thumb.offsetWidth;
      if (travel <= 0) {
        return;
      }
      const scrollable = inner.scrollWidth - inner.clientWidth;
      inner.scrollLeft = originScroll + ((event.clientX - originX) / travel) * scrollable;
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      bar.classList.remove('is-dragging');
    };
    thumb.addEventListener('pointerdown', (event: PointerEvent) => {
      originX = event.clientX;
      originScroll = inner.scrollLeft;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      bar.classList.add('is-dragging');
      // Otherwise the drag selects the rows behind it.
      event.preventDefault();
    });

    // Clicking the rail jumps a screenful, as a real scrollbar's track does.
    bar.addEventListener('pointerdown', (event: PointerEvent) => {
      if (event.target === thumb) {
        return;
      }
      const offset = event.clientX - bar.getBoundingClientRect().left;
      const direction = offset < thumb.offsetLeft ? -1 : 1;
      inner.scrollBy({left: direction * inner.clientWidth, behavior: 'smooth'});
    });

    return bar;
  }

  /**
   * Put the grip where the table is scrolled to, and size it to how much shows.
   */
  function layoutScrollbar(bar: HTMLElement, inner: HTMLElement): void {
    const thumb = bar.firstElementChild as HTMLElement | null;
    if (!thumb) {
      return;
    }
    const rail = bar.clientWidth;
    const scrollable = inner.scrollWidth - inner.clientWidth;
    if (rail <= 0 || scrollable <= 0) {
      return;
    }
    const width = Math.max(MIN_THUMB, (inner.clientWidth / inner.scrollWidth) * rail);
    // Against the travel the grip actually has, not the rail: the grip's own
    // width is the part of the rail it can never reach past.
    const offset = (inner.scrollLeft / scrollable) * (rail - width);
    const nextWidth = `${Math.round(width * 100) / 100}px`;
    if (thumb.style.width !== nextWidth) {
      thumb.style.width = nextWidth;
    }
    thumb.style.transform = `translateX(${Math.round(offset * 100) / 100}px)`;
  }

  /**
   * Measure the pinned columns and publish their offsets on the wrapper.
   *
   * Offsets are cumulative widths, not rect.left deltas: once a cell is pinned
   * its rect.left already includes the sticky shift, so measuring that way is
   * self-referential and drifts as the table scrolls. Widths are unaffected.
   *
   * The running total is kept fractional rather than rounded. A pinned column
   * has to land exactly on its neighbour's trailing edge: round it down and the
   * column visibly jumps a pixel left the moment the table scrolls, taking the
   * border it shares with its neighbour with it; round it up and a hairline
   * opens that the columns behind show through. The remaining sub-pixel -- the
   * cloned header and the body disagree by a fraction, so one offset cannot suit
   * both -- is covered in CSS by .sticky--left/.sticky--right's seam overlay.
   *
   * @return The widths of the left- and right-pinned groups.
   */
  function applyStickyOffsets(table: HTMLElement, wrapper: HTMLElement): {left: number, right: number} {
    const cells = getMeasureCells(table);
    let left = 0;
    let right = 0;

    for (let i = 0; i < cells.length; i++) {
      if (!cells[i].classList.contains('sticky--left')) {
        break;
      }
      setVar(wrapper, `--sticky-left-${i}`, left);
      left += cells[i].getBoundingClientRect().width;
    }

    for (let i = cells.length - 1, ordinal = 0; i >= 0; i--, ordinal++) {
      if (!cells[i].classList.contains('sticky--right')) {
        break;
      }
      setVar(wrapper, `--sticky-right-${ordinal}`, right);
      right += cells[i].getBoundingClientRect().width;
    }

    return {left, right};
  }

  function processTable(table: HTMLElement): void {
    const wrapper = table.closest<HTMLDivElement>('.table--wrapper');
    if (!wrapper) {
      return;
    }
    // The question is asked differently on each side of the switch, because
    // .table--overflow changes the very widths it is decided from: it strips
    // the borders off the table's outer edges, narrowing the table by up to
    // 2px. Asked the same way both times, a table whose natural width falls in
    // that band overflows, is narrowed until it fits, loses the class, gets its
    // borders back and overflows again -- every frame, for as long as the page
    // is open, with a ResizeObserver loop error each time.
    //
    // Unflagged, the table is measured against the wrapper rather than the
    // scroll container, which only gains its border once the class lands. The
    // epsilon absorbs sub-pixel noise.
    //
    // Flagged, the table stretches to fill .table--inner, so it overflows
    // exactly while its content is wider than that scrollport. The scrollport
    // is narrower than the wrapper by its own left and right borders, which are
    // as wide as the edge borders the class stripped, so a table that fits it
    // still fits the wrapper once those borders return, and the two answers
    // leave a gap between them that nothing can flap across.
    const inner = table.closest<HTMLDivElement>('.table--inner');
    const hasOverflow = wrapper.classList.contains('table--overflow') && inner
      ? inner.scrollWidth > inner.clientWidth
      : table.getBoundingClientRect().width > wrapper.clientWidth + 1;
    wrapper.classList.toggle('table--overflow', hasOverflow);

    if (hasOverflow && inner) {
      layoutScrollbar(ensureScrollbar(wrapper, inner), inner);
    }

    const {left, right} = applyStickyOffsets(table, wrapper);
    const available = inner ? inner.clientWidth : wrapper.clientWidth;
    const budget = Math.max(MIN_SCROLLPORT, available * SCROLLPORT_SHARE);

    // The groups shed in one order only, left first. The operations column is
    // the last thing to unpin because it holds the actions, which
    // resolveStickyColumns() already ranks above a readable label where the two
    // groups collide; a narrow screen is the same question asked again.
    //
    // Pinning is switched off here rather than switched on, so that a JS failure
    // leaves the columns pinned as they were rather than unpinning them.
    wrapper.classList.toggle('table--unpinned', !hasOverflow || available - right < budget);
    wrapper.classList.toggle('table--unpinned-left', available - left - right < budget);
  }

  Drupal.behaviors.neoBaseTable = {};
  Drupal.behaviors.neoBaseTable.attach = (context:HTMLElement) => {
    // Scoped to the real table: the header clone that tableheader.ts inserts is
    // also a <table> inside the wrapper, and would otherwise be picked up on an
    // AJAX re-attach and fight the original over .table--overflow.
    once('neoBase.table', '.table--inner > table', context).forEach((table:HTMLElement) => {
      const resizeObserver = new ResizeObserver((_entries) => {
        processTable(table);
      });
      resizeObserver.observe(table);
      // A column can change width without the table's total width changing, so
      // the header cells have to be watched individually as well.
      getMeasureCells(table).forEach((cell) => {
        resizeObserver.observe(cell);
      });
      // And the wrapper, which is the only one of the three that a change of
      // viewport moves. Every measurement here is the table against the space
      // it has, and a table already wider than that space keeps its width --
      // and its cells keep theirs -- however narrow the window gets. Watching
      // only those, a table that overflowed once stayed overflowing, and a
      // column unpinned on a narrow screen never pinned itself again.
      const wrapper = table.closest<HTMLDivElement>('.table--wrapper');
      if (wrapper) {
        resizeObserver.observe(wrapper);
      }
    });
  }

})(Drupal, once);

export {};
