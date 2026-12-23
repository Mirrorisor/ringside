"""Checks of the simulations' own handling of inputs and outputs: python3 sim/test_sims.py"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import portfolio_margin  # noqa: E402
import private_book  # noqa: E402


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


if __name__ == "__main__":
    unittest.main()
