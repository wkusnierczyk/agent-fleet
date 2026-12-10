import { Command } from 'commander';
import { isSettingName, readConfig, settingNames, settings, writeSetting } from '../config.ts';
import { fleetHome } from '../paths.ts';
import { CliError } from './client.ts';

/** `fleet config`: the settings, and a change to one. The daemon reads them as it goes; no restart. */
export function configCommand(): Command {
  return new Command('config')
    .description('show the settings, or change one')
    .argument('[name]')
    .argument('[value]')
    .action((name?: string, value?: string) => {
      const home = fleetHome();
      if (name === undefined) {
        const config = readConfig(home);
        for (const each of settingNames)
          console.log(`${each} = ${config[each]}\n    ${settings[each].description}`);
        return;
      }
      if (!isSettingName(name))
        throw new CliError(`There is no setting ${name}. See them with: fleet config`);
      if (value !== undefined) writeSetting(home, name, value);
      console.log(`${name} = ${readConfig(home)[name]}`);
    });
}
