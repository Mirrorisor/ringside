"""Checks of the simulations' own handling of inputs and outputs: python3 sim/test_sims.py"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import binance_candles  # noqa: E402
import minute_prices  # noqa: E402
import numpy as np  # noqa: E402
import portfolio_margin  # noqa: E402
import private_book  # noqa: E402
import private_book_real  # noqa: E402

try:
    import private_book_minute as minute_book
except ImportError:             # it needs numba
    minute_book = None


class Candles(unittest.TestCase):
    def test_series_are_joined_on_their_timestamps(self):
        rows = {
            "SOL": [[1, 10.0], [2, 11.0], [3, 12.0], [4, 13.0]],
            "BTC": [[1, 20.0], [3, 22.0], [4, 23.0]],          # an hour is missing
            "ETH": [[4, 33.0], [3, 32.0], [2, 31.0], [1, 30.0]],
        }
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "c.json")
            with open(path, "w") as f:
                json.dump(rows, f)
            got = portfolio_margin.joined_candles(path, hours=10)
            self.assertEqual(got.tolist(), [[10.0, 20.0, 30.0], [12.0, 22.0, 32.0], [13.0, 23.0, 33.0]])
            self.assertEqual(portfolio_margin.joined_candles(path, hours=2).tolist(), [[12.0, 22.0, 32.0], [13.0, 23.0, 33.0]])


class LpLoss(unittest.TestCase):
    def test_the_summary_gives_the_loss_as_a_share_and_the_seeds_over_the_line(self):
        row = dict(capacity=0.5, max_total_over_lp=1.0, refused=1, opened=1, over_bound=0, forfeits=0, shortfall=0, shortfall_usd=0.0)
        got = private_book.summarize([row | {"stress_share": 0.02, "lp_pnl": -600_000.0}, row | {"stress_share": 0.005, "lp_pnl": -400_000.0}])
        self.assertAlmostEqual(got["lp_loss_share"], 0.5)
        self.assertEqual(got["seeds_over_line"], 1)


class RealPrices(unittest.TestCase):
    def test_a_missing_candle_repeats_the_last_close(self):
        rows, filled = binance_candles.fill_gaps({0: 10.0, 3600: 11.0, 10800: 13.0}, 0, 10800, 3600)
        self.assertEqual(rows, [[3600, 10.0], [7200, 11.0], [10800, 11.0], [14400, 13.0]])
        self.assertEqual(filled, [7200])

    def test_a_year_holds_the_closes_of_its_own_hours(self):
        start = 1672531200  # 1 Jan 2023 00:00 UTC, the close of the last hour of 2022
        rows = np.array([[start + 3600 * i, float(i)] for i in range(-2, 3)])
        self.assertEqual(private_book_real.closes(rows, "2022", 1).tolist(), [-2.0, -1.0, 0.0])
        self.assertEqual(private_book_real.closes(rows, "2023", 1).tolist(), [1.0, 2.0])

    def test_opens_stop_at_the_fill_share(self):
        path = np.full(48, 100.0)
        peak = {}
        for fill in (1.0, 0.5):
            stream = private_book.traders(np.random.default_rng(0), len(path))
            peak[fill] = private_book.run(path, stream, "range", 0.05, np.random.default_rng(1), fill=fill)["max_total_over_lp"]
        self.assertGreater(peak[1.0], 0.9)
        self.assertLess(peak[0.5], 0.55)


class MinutePrices(unittest.TestCase):
    def test_a_missing_minute_is_flat_at_the_last_close(self):
        got, missing = minute_prices.fill_gaps({10: (1.0, 3.0, 0.5, 2.0), 12: (4.0, 5.0, 4.0, 5.0)}, 10, 13)
        self.assertEqual(got.tolist(), [[1.0, 3.0, 0.5, 2.0], [2.0, 2.0, 2.0, 2.0], [4.0, 5.0, 4.0, 5.0]])
        self.assertEqual(missing, 1)


@unittest.skipUnless(minute_book, "needs numba")
class MinuteBook(unittest.TestCase):
    def setUp(self):
        self.path = private_book.synthetic_path(np.random.default_rng(5), 60 * 24, 0.85)

    def book(self, path, seed=0, **options):
        stream = minute_book.traders(np.random.default_rng(seed), len(path), 1, 0.65)
        return minute_book.run(path, path, path, stream, np.random.default_rng(seed + 1), per_hour=1, grace=1, prompt=True, **options)

    def test_hourly_steps_give_the_figures_of_the_original(self):
        hourly = private_book.traders(np.random.default_rng(3), len(self.path))
        cols = [np.array(c) for c in zip(*(row for hour in hourly for row in hour))]
        start = np.concatenate([[0], np.cumsum([len(hour) for hour in hourly])]).astype(np.int64)
        stream = (start, *cols[:3], *(c.astype(np.int64) for c in cols[3:6]), cols[6])
        for rule in ("today", "range"):
            for fill in (1.0, 0.9):
                a = private_book.run(self.path, hourly, rule, 0.05, np.random.default_rng(4), fill=fill, funding=1e-5)
                b = minute_book.run(self.path, self.path, self.path, stream, np.random.default_rng(4), per_hour=1, grace=1, prompt=True,
                                    rule=rule, fill=fill, funding=1e-5 * 365 * 24)
                for k in ("opened", "refused", "over_bound", "shortfall", "forfeits", "settled"):
                    self.assertEqual(a[k], b[k], (rule, fill, k))
                for k in ("final_lp", "capacity"):
                    self.assertAlmostEqual(a[k] / b[k], 1.0, places=9)
                self.assertAlmostEqual(a["max_total_over_lp"], b["peak"], places=9)

    def test_withdrawals_stop_at_their_line(self):
        flat = np.full(24 * 20, 100.0)      # nothing moves, so only the withdrawals can fill the vault
        full, stopped = (self.book(flat, fill=0.8, leave=0.05, leave_to=line) for line in (1.0, 0.8))
        self.assertAlmostEqual(full["peak"], 1.0, places=6)
        self.assertLess(stopped["peak"], 0.81)
        self.assertGreater(full["left"], stopped["left"])

    def test_a_crowd_takes_the_side_it_is_given(self):
        rising = 100.0 * np.exp(np.linspace(0, 0.5, 24 * 20))
        longs, shorts = (self.book(rising, crowd=side)["vault_change"] for side in (1, -1))
        self.assertLess(longs, 0)
        self.assertGreater(shorts, 0)


if __name__ == "__main__":
    unittest.main()
