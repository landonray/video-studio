import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
// The teammate guide is one file, shown here and kept in the repo (docs/teammate-guide.md).
import guide from '../../../docs/teammate-guide.md?raw';

export function HelpPage() {
  return (
    <article className="help prose">
      <Markdown remarkPlugins={[remarkGfm]}>{guide}</Markdown>
    </article>
  );
}
