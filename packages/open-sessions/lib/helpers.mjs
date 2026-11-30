import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, sep } from 'node:path';

export function helperCommands(overrides = {}) {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  // PATH='' would search the child's cwd, including for /usr/bin/env shebangs.
  if (!dirs.length) throw Object.assign(new Error('PATH has no absolute directories'), { code: 'ENOENT' });
  return {
    env: { ...process.env, ...overrides, PATH: dirs.join(delimiter) },
    executable(command) {
      if (isAbsolute(command)) return command; // Trusted explicit path.
      if (!command || command.includes(sep)) throw new Error('Helper must be a command name or an absolute path');
      for (const dir of dirs) {
        const path = `${dir}/${command}`;
        try {
          if (!statSync(path).isFile()) continue;
          accessSync(path, constants.X_OK);
          return path;
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) throw error;
        }
      }
      throw Object.assign(new Error(`Could not find executable ${command} in absolute PATH directories`), { code: 'ENOENT' });
    },
  };
}
