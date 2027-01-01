"""Execution evidence required by both throughput benchmarks."""
import unittest

from run import native_timings


class NativeTimings(unittest.TestCase):
    def test_execution(self):
        end = "call_ns=1000 native=1 feedback=0 unchanged=1\n"
        first = "call=1 dispatch=turbofan deopts=0\n" + end
        second = "call=2 dispatch=turbofan deopts=0\n" + end
        self.assertEqual(native_timings(first + second, 2), [0.001, 0.001])
        for trace in [first + first, second + first, first + end, end + end,
                      end + first + second.removesuffix(end),
                      first + second + end.replace("native=1", "native=0"),
                      first + second.replace("turbofan", "ignition"),
                      first + second.replace("deopts=0", "deopts=1"),
                      first + second.replace("native=1", "native=0"),
                      first + "deopt=deopt-eager function=times\n" + second]:
            with self.assertRaises(RuntimeError):
                native_timings(trace, 2)
        self.assertEqual(native_timings(end, 1, allow_legacy=True), [0.001])
        with self.assertRaises(RuntimeError):
            native_timings("deopt=deopt-eager function=run\n" + end, 1, allow_legacy=True)


if __name__ == "__main__":
    unittest.main()
