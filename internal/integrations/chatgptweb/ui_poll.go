package chatgptweb

import (
	"context"
	"fmt"
	"time"
)

const (
	uiPollInputInterval     = 75 * time.Millisecond
	uiPollControlInterval   = 100 * time.Millisecond
	uiPollPopupInterval     = 200 * time.Millisecond
	uiPollLifecycleInterval = 200 * time.Millisecond
)

func pollUI(ctx context.Context, timeout, interval time.Duration, check func(context.Context) (bool, error)) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if timeout <= 0 || interval <= 0 {
		return context.DeadlineExceeded
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	for {
		if err := probeCtx.Err(); err != nil {
			return err
		}
		ready, err := check(probeCtx)
		if err != nil {
			return err
		}
		if err := probeCtx.Err(); err != nil {
			return err
		}
		if ready {
			return nil
		}
		select {
		case <-probeCtx.Done():
			return probeCtx.Err()
		case <-time.After(interval):
		}
	}
}

func pagePollingPrelude() string {
	return fmt.Sprintf(`const uiPollInput=%d,uiPollControl=%d,uiPollPopup=%d;
const pollUI=async(check,timeout,interval)=>{const until=Date.now()+timeout;let first=true;for(;;){if(!first&&Date.now()>=until)return null;first=false;const value=await check();if(value)return value;const remaining=until-Date.now();if(remaining<=0)return null;await new Promise(resolve=>setTimeout(resolve,Math.min(interval,remaining)));}};`,
		uiPollInputInterval.Milliseconds(), uiPollControlInterval.Milliseconds(), uiPollPopupInterval.Milliseconds())
}
