import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function testDirectories(test, defaultPrefix) {
  const directories = [];
  test.afterEach(() => {
    const errors = [];
    for (const directory of directories.splice(0)) {
      try { directory.remove(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Nettoyage des fixtures Archipel en échec');
  });
  return (prefix = defaultPrefix) => {
    const directory = mkdtempDisposableSync(join(tmpdir(), prefix));
    directories.push(directory);
    return directory.path;
  };
}
