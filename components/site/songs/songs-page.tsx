import { Container } from "../container";
import { SongSection } from "./song-section";

/** /songs: the general code, song requests with no table behind them. */
export function SongsPage() {
  return (
    <Container className="pb-20 pt-6 sm:pb-28 sm:pt-12">
      <div className="mx-auto max-w-xl">
        <SongSection headingAs="h1" />
      </div>
    </Container>
  );
}
