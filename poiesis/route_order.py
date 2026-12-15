"""Reduce pen-up travel while keeping the ink and direction of each stroke."""
from itertools import islice
from math import dist


def travel(lines, start, end):
    total = 0.
    for line in lines:
        total += dist(start, line[0])
        start = line[-1]
    return total + dist(start, end)


def shortest_order(lines, start, end):
    # Look ahead a bounded number of strokes. Also try spatial order so a file
    # whose successive strokes jump across the page can escape its input order.
    best = lines
    distance = travel(lines, start, end)
    for sequence in (lines, sorted(lines, key=lambda line: line[0])):
        remaining = iter(sequence)
        window = list(islice(remaining, 32))
        route = []
        point = start
        while window:
            idx = min(range(len(window)), key=lambda i: dist(point, window[i][0]))
            route.append(window.pop(idx))
            point = route[-1][-1]
            following = next(remaining, None)
            if following is not None:
                window.append(following)
        candidate = travel(route, start, end)
        if candidate < distance:
            best, distance = route, candidate
    return best
