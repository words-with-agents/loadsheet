// Let the CLI's stdout error listener handle a broken pipe before exiting.
export const printAndExit = (text: string): Promise<never> =>
  new Promise(() => {
    process.stdout.write(text, (error) => {
      if (!error) process.exit(0);
    });
  });
