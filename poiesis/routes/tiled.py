"""A project owns one durable, explicitly driven, two-pass plot job."""
from __future__ import annotations

import gzip
import json
import os
import tempfile
from bisect import bisect_left
from functools import lru_cache
from math import dist, isfinite
from pathlib import Path
from typing import Literal, Optional
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, Field

from .. import tiled_plot as tp
from ..device import DeviceError
from ..plotter import to_svg
from ..project import Project
from .composition import _active, _check_revision, _target
from ._common import active_project, bad, busy, guard, state
from .plot import PlanReq, collect_items


class PlanTiled(BaseModel):
    scope: Literal["all", "artwork", "area"] = "all"
    id: Optional[str] = None
    base_revision: Optional[str] = None
    tolerance_mm: float = Field(8.9, ge=0, allow_inf_nan=False)
    angle_deg: float = Field(3., ge=0, le=45, allow_inf_nan=False)


class Command(BaseModel):
    job_id: str
    revision: int
    action: Literal["anchor", "capture", "approach", "check", "jog", "run", "stop", "next", "realign", "recover", "reuse_pose", "use_landmarks", "discard"]
    mark: Optional[str] = None
    dx: float = Field(0., allow_inf_nan=False)
    dy: float = Field(0., allow_inf_nan=False)
    progress_mm: Optional[float] = Field(None, ge=0, allow_inf_nan=False)
    confirm_all: bool = False
    completed_runs: Optional[int] = Field(None, ge=0)
    assert_unmoved: bool = False


def write_file(path, data, *, compressed=False):
    """The journal becomes visible only after the entire replacement is durable."""
    path.parent.mkdir(exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            payload = json.dumps(data, allow_nan=False, separators=(",", ":")).encode("utf8")
            stream.write(gzip.compress(payload, compresslevel=1) if compressed else payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(tmp).unlink(missing_ok=True)


@lru_cache(maxsize=2)
def frozen_paths(folder, snapshot_id):
    with gzip.open(folder / (snapshot_id + ".json.gz"), "rt", encoding="utf8") as stream:
        return json.load(stream)


def read_job(folder):
    try:
        return json.loads((folder / "job.json").read_bytes())
    except FileNotFoundError:
        return None


def save(folder, job):
    job["revision"] += 1
    write_file(folder / "job.json", job)


def register(app):
    lock = state().project_lifecycle_lock
    # A second browser can read a run, but only the server which launched it can
    # certify its completion. An abandoned intent always becomes human review.
    active_runs = state().tiled_runs
    base = "/api/projects/{slug}/tiled"

    def token(st):
        return [st.session_id, st.device.reference_epoch]

    def need_alignment(folder, job):
        from ..tile_landmarks import candidates

        if job.get("last_alignment"):
            job["alternatives"] = candidates(job, frozen_paths(folder, job["id"]))
        tp.reset_pose(job)
        job.update(reference=None, preview=[], landmark_mode=False)

    def load(folder, st):
        job = read_job(folder)
        if job is None:
            return None
        if job["stage"] == "running" and job["id"] not in active_runs:
            job.update(stage="review", issue="Studio restarted during this run. Inspect the sheet to confirm progress.")
            save(folder, job)
        elif job["stage"] in ("align", "ready") and job["reference"] and job["reference"] != token(st):
            need_alignment(folder,job)
            job["issue"] = "The carriage reference changed. Register this placement again."
            save(folder, job)
        return job

    def batch(folder):
        with gzip.open(folder / "batch.json.gz", "rt", encoding="utf8") as stream:
            return json.load(stream)

    @lru_cache(maxsize=1)
    def review_geometry(folder, ident, revision):
        # Both tokens matter: the same project can contain several interrupted
        # batches over its lifetime. Only the latest reviewed batch occupies RAM.
        runs = batch(folder)
        offsets = []
        distance = 0.
        for run in runs:
            distance += tp.length(run["path"])
            offsets.append(distance)
        return runs, offsets

    def update_preview(job, paths):
        runs = tp.compute(job, paths)
        if job["stage"]=="ready":
            job["last_alignment"] = {key:job.get(key) for key in ("pose","captures","alternatives","landmark_mode")}
        world = [r["path"] for r in runs]
        job["preview"] = [[tp.geo.to_world(job["pose"], p) for p in line] for line in tp.thumbnail(world)]
        return runs

    def view(folder, job):
        if not job:
            return None
        private = {"observations", "mark_done", "done", "reference", "weights", "released", "alternatives", "last_alignment", "survey_measurements", "survey_recheck_counts"}
        data = {k:v for k,v in job.items() if k not in private}
        protected = tp.reserved(job) if job["phase"] == "draw" else (set(job["marks"]) if job["phase"]=="survey" else set())
        released = sorted(set(job["marks"]) - protected - set(job["released"]))
        weight = sum(job["weights"])
        complete = sum(job["weights"][int(i)] * sum(b-a for a,b in intervals)
                       for i,intervals in job["done"].items())
        stage = job["stage"]
        data.update(marks={**job["marks"],**job.get("alternatives",{})},
                    alternative_marks=list(job.get("alternatives",{})),can_reuse_pose=bool(job.get("last_alignment")) and stage=="align",
                    uncertain_count=0, needed=tp.required(job) if job["phase"] != "done" else [],
                    remaining_marks=sorted(protected), released_marks=released if job["phase"]=="draw" else [],
                    progress=1. if job["phase"]=="done" else min(1.,complete/weight),
                    can_run=stage=="ready", uncertain_mm=0.)
        if stage == "review":
            runs, offsets = review_geometry(folder,job["id"],job["revision"])
            lines = [r["path"] for r in runs]
            data["review_sampled"] = sum(map(len,lines)) > 6000
            if data["review_sampled"]:
                lines = tp.thumbnail(lines)
            data["preview"] = [[tp.geo.to_world(job["pose"],p) for p in line] for line in lines]
            data["uncertain_count"] = len(runs)
            data["uncertain_mm"] = offsets[-1]*25.4
        return data

    @app.get(base)
    def inspect(slug: str):
        with lock:
            folder = active_project(slug).path / ".tiled-plot"
            return view(folder, load(folder,state()))

    @app.get(base+"/batch")
    def batch_paths(slug: str, job_id: str, revision: int):
        with lock:
            folder = active_project(slug).path / ".tiled-plot"
            job = load(folder,state())
            if not job or job["id"] != job_id or job["revision"] != revision:
                raise HTTPException(409,"This placement has changed. Refresh before requesting its paths.")
            if job["stage"] == "ready":
                runs = tp.compute(job,frozen_paths(folder,job_id))
            elif job["stage"] in ("running","review"):
                runs = batch(folder)
            else:
                raise HTTPException(409,"This placement has no active batch.")
            return {"pose":job["pose"],"paths":[[tp.geo.to_world(job["pose"],p) for p in r["path"]] for r in runs]}

    @app.get(base+"/review-point")
    def review_point(slug: str, job_id: str, revision: int,
                     progress_mm: Optional[float]=None, completed_runs: Optional[int]=None):
        with lock:
            folder=active_project(slug).path / ".tiled-plot"
            job=load(folder,state())
            if not job or (job["id"],job["revision"],job["stage"])!=(job_id,revision,"review"):
                raise HTTPException(409,"This interrupted run has changed. Refresh its status.")
            runs,offsets=review_geometry(folder,job_id,revision)
            if (completed_runs is None)==(progress_mm is None):
                raise HTTPException(400,"Choose a stroke count or a pen-down distance.")
            if completed_runs is not None:
                if not 0<=completed_runs<=len(runs):
                    raise HTTPException(400,"The count is outside this batch.")
                point = runs[completed_runs-1]["path"][-1] if completed_runs else runs[0]["path"][0]
            else:
                if not isfinite(progress_mm) or not 0<=progress_mm<=25.4*offsets[-1]+1e-6:
                    raise HTTPException(400,"The distance is outside this batch.")
                distance = min(progress_mm/25.4,offsets[-1])
                index = bisect_left(offsets,distance)
                left = distance - (offsets[index-1] if index else 0.)
                line = runs[index]["path"]
                point = line[-1]
                for a,b in zip(line,line[1:]):
                    step=dist(a,b)
                    if step and left<=step:
                        point=[u+(v-u)*left/step for u,v in zip(a,b)]
                        break
                    left-=step
            return {"point":tp.geo.to_world(job["pose"],point)}

    def build_plan(project, req, travel):
        items=collect_items(PlanReq(scope=req.scope,id=req.id),project)
        paths,sheet=tp.freeze(project,items,req.id if req.scope=="area" else None)
        return paths,tp.make_plan(paths,sheet,travel,req.tolerance_mm/25.4,req.angle_deg)

    @app.post(base+"/preview")
    def preview(slug: str, req: PlanTiled):
        path=_target(slug)
        revision=_check_revision(path,req.base_revision)
        project=_active(path) or Project.load(path,preserve_empty_selection=True)
        paths,plan=guard(build_plan,project,req,tuple(state().settings.travel))
        _check_revision(path,revision)
        return {**plan,"base_revision":revision,"paths":paths,
                "draw_route":plan["planned_route"]}

    @app.post(base)
    def create(slug: str, req: PlanTiled):
        project = active_project(slug)
        st = state()
        revision = _check_revision(project.path.resolve(),req.base_revision)
        travel = tuple(st.settings.travel)
        folder = project.path / ".tiled-plot"
        with lock:
            if read_job(folder):
                raise HTTPException(409, "Discard or resume the saved tiled plot first.")
        paths, plan = guard(build_plan,project,req,travel)
        with lock:
            if active_project(slug) is not project or tuple(st.settings.travel)!=travel:
                raise HTTPException(409,"Project or travel changed during planning. Plan again.")
            _check_revision(project.path.resolve(),revision)
            if read_job(folder):
                raise HTTPException(409,"A tiled plot has already been created.")
            job = dict(plan,id=uuid4().hex,revision=0,phase="survey",stage="align",index=0,
                       route=list(range(len(plan["tiles"]))),scope=req.model_dump(include={"scope","id"}),
                       reference=None,target=None,pose=None,captures={},observations={},mark_done={},done={},
                       issue="",overview=tp.thumbnail(paths),preview=[],released=[],alternatives={},landmark_mode=False,last_alignment=None,survey_measurements=None,
                       weights=[max(tp.length(line),.001) for line in paths],
                       error_limit=max(.30,st.settings.stroke_width_mm)/25.4,
                       # A 6 mm square tape patch, plus residual and nib clearance.
                       patch_radius=(3*2**.5 + max(.30,st.settings.stroke_width_mm)
                                     + st.settings.stroke_width_mm/2)/25.4)
            write_file(folder / (job["id"]+".json.gz"),paths,compressed=True)
            save(folder,job)
            return view(folder,job)

    def finish(folder, ident, report):
        with lock:
            try:
                job=read_job(folder)
                if not job or job["id"]!=ident or job["stage"]!="running":
                    return
                if report["stopped"] or report["error"] or report["report"] is None:
                    job.update(stage="review",issue=report["error"] or "The run stopped. Inspect the last confirmed pen stroke.")
                else:
                    key=tp.ledger_key(job)
                    job[key]=tp.ink.commit(job[key],batch(folder))
                    job.update(stage="complete",preview=[],issue="")
                save(folder,job)
            finally:
                active_runs.discard(ident)

    def recover(folder, job, req):
        choices = sum((req.progress_mm is not None, req.completed_runs is not None, req.confirm_all))
        if job["stage"] != "review" or choices != 1:
            raise ValueError("Confirm the interrupted run using one distance or stroke count.")
        runs=batch(folder)
        if req.completed_runs is not None:
            if req.completed_runs>len(runs):
                raise ValueError("Choose a stroke count within the interrupted batch.")
            confirmed=runs[:req.completed_runs]
        else:
            confirmed=runs if req.confirm_all else tp.partial(runs,req.progress_mm)
        key=tp.ledger_key(job)
        job[key]=tp.ink.commit(job[key],confirmed)
        if len(confirmed)==len(runs) and all(r["end"]==s["end"] for r,s in zip(confirmed,runs)):
            job.update(stage="complete",preview=[],issue="")
        else:
            need_alignment(folder,job)

    def run_batch(st, folder, job, paths, device):
        if job["stage"]!="ready" or job["reference"]!=token(st):
            raise ValueError("Register this placement before running it.")
        runs=update_preview(job,paths)
        if job["stage"]!="ready" or not runs:
            raise ValueError(job["issue"] or "There is no ink ready to draw.")
        svg=to_svg([r["path"] for r in runs],travel=tuple(job["travel"]))
        write_file(folder / "batch.json.gz",runs,compressed=True)
        job.update(stage="running")
        if job["phase"]=="survey" and not job.get("survey_measurements"):
            job["survey_measurements"]=tp.survey_measurements(job)
        if job["phase"]=="draw":
            job["released"]=sorted(set(job["marks"])-tp.reserved(job))
        save(folder,job)
        active_runs.add(job["id"])
        try:
            device.start_plot(svg,planned_travel=tuple(job["travel"]),expected_target=job["target"],
                              strict_order=True,owner_id=job["id"],expected_reference_epoch=job["reference"][1],
                              tile_context={"tile_revision":job["revision"],"tile_project_slug":folder.parent.name,
                                            "tile_pose":{k:job["pose"][k] for k in ("x","y","angle")}},
                              on_complete=lambda report: finish(folder,job["id"],report))
        except Exception:
            # Even a transport failure can occur after motion starts.
            active_runs.discard(job["id"])
            job.update(stage="review",issue="The device could not confirm the run. Inspect the sheet.")
            save(folder,job)
            raise
        return view(folder,job)

    def perform(slug, req):
        st=state()
        folder=active_project(slug).path / ".tiled-plot"
        job=load(folder,st)
        if not job or job["id"]!=req.job_id or job["revision"]!=req.revision:
            raise HTTPException(409,"This tiled plot changed. Refresh its status.")
        action=req.action
        if action=="stop":
            if job["stage"]!="running" or job["id"] not in active_runs:
                raise HTTPException(409,"This tiled batch already ended.")
            st.device.stop_plot(expected_owner_id=job["id"])
            return view(folder,job)
        if job["stage"]=="running":
            raise HTTPException(409,"Stop the running plot before changing this placement.")
        if action=="discard":
            (folder / "job.json").unlink()
            (folder / (job["id"]+".json.gz")).unlink(missing_ok=True)
            (folder / "batch.json.gz").unlink(missing_ok=True)
            return None
        if job["phase"]=="done":
            raise ValueError("This tiled plot is complete.")
        paths=frozen_paths(folder,job["id"])
        if action=="recover":
            recover(folder, job, req)
        elif job["stage"]=="review":
            raise ValueError("Review the interrupted batch first.")
        elif action=="next":
            tp.next_station(job,paths)
            job.update(reference=None,preview=[],last_alignment=None,survey_measurements=None,alternatives={},landmark_mode=False)
        elif action=="realign":
            if job["stage"]=="complete":
                raise ValueError("Continue to the next placement.")
            need_alignment(folder,job)
        else:
            device=st.device
            status=device.status()
            if job["stage"]=="complete" or not status["connected"] or not status["position_known"] or status["busy"]:
                raise HTTPException(409,"A registered, homed, idle device is required for this placement.")
            if list(status["travel"])!=job["travel"] or job["target"] not in (None,status["target"]):
                raise HTTPException(409,"Connect the original target with the same travel to resume this job.")
            measured_reference=[st.session_id,status["reference_epoch"]]
            if job["reference"] and job["reference"]!=measured_reference:
                raise HTTPException(409,"The carriage reference changed. Refresh this placement.")
            if action=="run":
                return run_batch(st, folder, job, paths, device)
            if job["stage"]!="align":
                raise ValueError("Use Realign before measuring this placement again.")
            if action=="jog":
                x,y=status["position"]
                point=device.clamp(x+req.dx,y+req.dy)
                device.approach(*point,expected_target=status["target"],expected_reference_epoch=measured_reference[1],
                                planned_travel=tuple(job["travel"]))
                return view(folder,job)
            if action=="use_landmarks":
                if not job.get("alternatives"):
                    raise ValueError("There are too few surviving landmarks in this placement.")
                tp.reset_pose(job)
                job["landmark_mode"]=True
            elif action=="reuse_pose":
                if not job.get("last_alignment") or not req.assert_unmoved:
                    raise ValueError("Confirm the plotter, sheet and physical carriage origin stayed in place.")
                alignment=job["last_alignment"]
                job.update(alignment)
                job["reference"]=measured_reference
            elif action=="anchor":
                if job["phase"]!="survey" or job["index"]!=0:
                    raise ValueError("Only the survey's first placement can be anchored directly.")
                if job.get("mark_done"):
                    raise ValueError("This position already has marks. Recover the original placement or use surviving landmarks.")
                job.update(pose=tp.nominal(tp.tile(job)),target=status["target"],reference=measured_reference)
            else:
                needed=tp.required(job)
                mark=req.mark or next((k for k in needed if k not in job["captures"]),None)
                if not mark or mark not in needed:
                    raise ValueError("Choose a registration mark for this placement.")
                if action in ("approach","check"):
                    if action=="check" and (not job["pose"] or len(job["captures"])<2):
                        raise ValueError("Capture two marks before approaching the check mark.")
                    point = tp.predicted_mark(job, mark)
                    if not tp.reachable(point,job["travel"]):
                        raise ValueError("The predicted mark is beyond travel. Reposition and realign.")
                    device.approach(*point,expected_target=status["target"],expected_reference_epoch=measured_reference[1],
                                    planned_travel=tuple(job["travel"]))
                    return view(folder,job)
                else:
                    if not status["pen_up"]:
                        raise ValueError("Raise the pen before capturing a mark.")
                    job["captures"][mark]=status["position"]
                    job.update(reference=measured_reference,target=status["target"])
            update_preview(job,paths)
        save(folder,job)
        return view(folder,job)

    @app.post(base+"/action")
    def action(slug: str, req: Command):
        with lock:
            try:
                return perform(slug,req)
            except DeviceError as exc:
                raise busy(exc)
            except ValueError as exc:
                raise bad(exc)
