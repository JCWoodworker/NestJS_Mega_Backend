import { runFeedCallback } from './bot-v2-listener.util';

describe('runFeedCallback', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('reports a rejected callback instead of leaving it unhandled', async () => {
    const unhandled = jest.fn();
    process.once('unhandledRejection', unhandled);
    const onError = jest.fn();
    const failure = new Error('Option chain fetch failed');

    runFeedCallback(async () => {
      throw failure;
    }, onError);
    await settle();
    process.removeListener('unhandledRejection', unhandled);

    expect(onError).toHaveBeenCalledWith(failure);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('reports a callback that throws before returning a promise', () => {
    const onError = jest.fn();
    const failure = new Error('no book');

    runFeedCallback(() => {
      throw failure;
    }, onError);

    expect(onError).toHaveBeenCalledWith(failure);
  });

  it('says nothing when the callback succeeds', async () => {
    const onError = jest.fn();
    const ran = jest.fn();

    runFeedCallback(async () => {
      ran();
    }, onError);
    await settle();

    expect(ran).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
