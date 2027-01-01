import { scrubUrl, scrubProps } from './scrubUrl';

test('drops sign-in codes, names and hashes but keeps campaign tags', () => {
  expect(scrubUrl('https://trysettle.app/?apiKey=k&oobCode=SECRET&mode=signIn#x')).toBe('https://trysettle.app/');
  expect(scrubUrl('https://trysettle.app/?story=Ana+and+Bo&utm_source=pickcard&utm_medium=share'))
    .toBe('https://trysettle.app/?utm_source=pickcard&utm_medium=share');
  expect(scrubUrl('https://x.test:bad/?oobCode=SECRET')).toBe('https://x.test:bad/');
});

test('leaves everything that is not a URL alone', () => {
  expect(scrubProps({ a: 1, b: 'solo', c: null, $current_url: 'https://a.test/?q=1' }))
    .toEqual({ a: 1, b: 'solo', c: null, $current_url: 'https://a.test/' });
  expect(scrubProps(undefined)).toBeUndefined();
});
