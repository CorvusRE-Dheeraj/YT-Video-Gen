import { StockLibrarySection } from '../components/media-library';
import { PageHeader } from '../components/ui/primitives';
import { useCan } from '../hooks/auth';
import { usePageTitle } from '../stores/header';

/** The Local Stock Media Library as its own page (also available under Settings → Media). */
export default function MediaLibrary() {
  usePageTitle('Media Library');
  const canEdit = useCan('EDITOR');
  return (
    <div className="mx-auto max-w-[1500px] p-4 sm:p-6">
      <PageHeader
        title="Media Library"
        description="Your own licensed videos and photos. The Local Stock Media Library provider picks scenes from here and fills in when Wikimedia Commons is busy."
      />
      <StockLibrarySection canEdit={canEdit} />
    </div>
  );
}
