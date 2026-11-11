// One place that builds outbound ticket links. Every "find tickets" fallback
// in the app (In Theaters list, Showtimes sheet) goes through here, so if an
// affiliate programme is ever joined, the tracking wrapper is added in this
// function and nowhere else.
export const ticketSearchUrl = (title) =>
  `https://www.fandango.com/search?q=${encodeURIComponent(title || '')}`;
