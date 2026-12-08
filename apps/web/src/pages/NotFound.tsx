import { Compass } from 'lucide-react';
import { Link } from 'react-router';
import { Button, EmptyState } from '../components/ui/primitives';
import { usePageTitle } from '../stores/header';

export default function NotFound() {
  usePageTitle('Not found');
  return (
    <EmptyState
      icon={<Compass className="h-5 w-5" />}
      title="Page not found"
      description="The page you are looking for does not exist or was moved."
      action={
        <Link to="/">
          <Button variant="primary">Back to overview</Button>
        </Link>
      }
    />
  );
}
