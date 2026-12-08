import { PageHeader } from '../components/ui/primitives';
import { usePageTitle } from '../stores/header';
import { VideoGrid } from './Videos';

export default function Published() {
  usePageTitle('Published Videos');
  return (
    <div className="mx-auto max-w-[1500px] p-6">
      <PageHeader
        title="Published Videos"
        description="Uploads that completed. Simulated (demo) uploads are labelled and are not on YouTube."
      />
      <VideoGrid published />
    </div>
  );
}
