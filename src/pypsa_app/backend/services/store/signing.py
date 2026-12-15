"""Presigned reads of blobs, signed per request and never cached."""

from pypsa_app.backend.bucket.client import Bucket
from pypsa_app.backend.schemas.store import PartUrl, SignedBlob


def sign_blob(bucket: Bucket, digest: str, size: int) -> SignedBlob:
    """Presigned GETs for a blob: a ``url``, ``parts`` when chunked, else neither.

    The parts are not checked, a missing one shows up as a bucket 404 on fetch.
    """
    if bucket.head(digest) is not None:
        return SignedBlob(hash=digest, size=size, url=bucket.presign_get(digest))
    chunks = bucket.chunk_list(digest)
    if chunks is None:
        return SignedBlob(hash=digest, size=size)
    parts = [
        PartUrl(hash=p.hash, size=p.size, url=bucket.presign_get(p.hash))
        for p in chunks.parts
    ]
    return SignedBlob(hash=digest, size=size, parts=parts)
